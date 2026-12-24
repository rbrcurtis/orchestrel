import { readFileSync, rmSync } from 'fs';
import { resolve, sep } from 'path';
import { messageBus } from '../bus';
import { Card } from '../models/Card';
import { buildPromptWithFiles } from '../sessions/manager';
import { clearCreatePending, markCreatePending, trackSession } from '../controllers/card-sessions';
import { ensureWorktree } from '../sessions/worktree';
import { windowForCard } from '../config/capabilities';
import { parseAppCommands, type AppSlashAction } from '../../shared/slash-commands';
import type { OrcdClient } from '../orcd-client';
import { SYSTEM_AUTHOR, type OrcdAuthor, type RewindTarget } from '../../shared/orcd-protocol';
import { prefsForAuthor } from './user-prefs';
import type { FileRef } from '../../shared/ws-protocol';

/** The socket/REST identity that drove a turn (numeric users.id is the stable key). */
export interface PromptIdentity {
  id: number;
  email: string;
  role: string;
}

function authorForIdentity(identity: PromptIdentity | undefined): OrcdAuthor {
  return identity ? { userId: identity.id, email: identity.email, kind: 'human' } : SYSTEM_AUTHOR;
}

export class CardExecutionError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

async function cardAndClient(cardId: number) {
  const card = await Card.findOneBy({ id: cardId });
  if (!card) throw new CardExecutionError(404, 'card_not_found', `Card ${cardId} not found`);

  const initState = await import('../init-state');
  const client = initState.getClientByNode(card.nodeName);
  if (!client?.isConnected()) {
    throw new CardExecutionError(503, 'node_unavailable', `Node ${card.nodeName} is not connected`);
  }
  return { card, client };
}

export async function submitCardPrompt(
  cardId: number,
  message: string,
  files?: FileRef[],
  identity?: PromptIdentity,
): Promise<Card | null> {
  const author = authorForIdentity(identity);
  // App slash commands (/done, /archive, /ready, /sleep, /delete) are addressed
  // to Orchestrel, not the model: strip them from the prompt, send what remains,
  // then apply the card action. A message of only app commands acts without
  // prompting. The moves go through cardService.updateCard — the same path as a
  // drag — so a mid-turn move keeps the session alive and the card parks when
  // it exits.
  const { text, action, sleepPhrase } = parseAppCommands(message);

  // Delete is terminal: the card is removed outright, so there is nothing to
  // prompt first — any remaining text is discarded with it. Returns null to
  // tell callers the card no longer exists.
  if (action === 'delete') {
    console.log(`[session:${cardId}] app command /delete: deleting card`);
    const { cardService } = await import('./card');
    await cardService.deleteCard(cardId);
    return null;
  }

  // /sleep parks the card and never prompts: a sleeping card must not run, so
  // text beside the command does not become the prompt — it becomes the prompt
  // for wake time ("... then check the deploy"), and the waker sends it then.
  // The card waits in ready until the waker releases it.
  if (action === 'sleep') {
    const { resolveSleepUntil, splitSleepArgument, SleepResolutionError } = await import('./sleep');
    const { phrase, prompt } = splitSleepArgument(sleepPhrase ?? '', text);
    try {
      const until = await resolveSleepUntil(phrase);
      console.log(
        `[session:${cardId}] app command /sleep: parked until ${new Date(until).toISOString()} ("${phrase}")` +
          (prompt ? ` then: ${prompt}` : ''),
      );
      const parked = await moveCardToColumn(cardId, 'ready', { sleepUntil: until, sleepPrompt: prompt });
      return parked;
    } catch (err) {
      console.warn(`[session:${cardId}] app command /sleep failed:`, err instanceof Error ? err.message : err);
      const msg = err instanceof Error ? err.message : String(err);
      // The resolver model being down is not the user's fault and the wait can
      // still happen: send the message as an ordinary prompt, command and all, so
      // orcd unpacks the stored /sleep prompt (~/.pi/agent/prompts/sleep.md) and
      // the session's own model does the wait with Bash — the path every /sleep
      // took before this app command existed. A phrase that is simply unreadable
      // keeps the error: guessing a time would park the card on a wrong date.
      if (err instanceof SleepResolutionError && err.unreachable) {
        console.log(`[session:${cardId}] app command /sleep: resolver down, sending it as a normal prompt`);
        broadcastCardError(cardId, `Sleep time not resolved (${msg}) — the card runs now and the agent does the wait.`);
        return sendPrompt(cardId, message, files, author);
      }
      broadcastCardError(cardId, `Sleep failed: ${msg}`);
      throw new CardExecutionError(422, 'sleep_unresolved', msg);
    }
  }

  const hasPrompt = text.trim().length > 0 || (files?.length ?? 0) > 0;

  if (!hasPrompt) {
    if (!action) throw new CardExecutionError(422, 'invalid_prompt', 'Prompt message must not be empty');
    console.log(`[session:${cardId}] app command /${action}: moving card without prompting`);
    return moveCardToColumn(cardId, action);
  }

  const card = await sendPrompt(cardId, text, files, author);
  if (action) {
    console.log(`[session:${cardId}] app command /${action}: moving card after prompt`);
    return moveCardToColumn(cardId, action);
  }
  return card;
}

// Everyone viewing the card must see the prompt, not just the socket that sent
// it: the sender echoes it optimistically client-side, but other viewers have
// nothing until the next history load without this broadcast.
function broadcastUserPrompt(cardId: number, text: string): void {
  if (!text.trim()) {
    console.log(`[session:${cardId}] skipping prompt broadcast — empty text`);
    return;
  }
  messageBus.publish(`card:${cardId}:sdk`, {
    type: 'user',
    message: { role: 'user', content: [{ type: 'text', text }] },
  });
}

// A failed app command has no session to report into, so publish the reason on
// the card's event stream where the transcript renders it as an error line.
// Without this the command fails silently and the card just does not move.
function broadcastCardError(cardId: number, message: string): void {
  messageBus.publish(`card:${cardId}:sdk`, { type: 'error', message });
}

// Move a card exactly like a drag would: cardService.updateCard applies the
// session lifecycle (mid-turn done/archive moves keep the session alive) and
// the save fires the board:changed handlers (worktree cleanup, reaper). Delete
// never reaches here — submitCardPrompt short-circuits it before prompting.
type MoveAction = Extract<AppSlashAction, 'done' | 'archive' | 'ready'>;
async function moveCardToColumn(cardId: number, column: MoveAction, extra: Partial<Card> = {}): Promise<Card> {
  const data: Partial<Card> = { column, ...extra };
  // Position-sorted columns (all but archive) sort by position; append the
  // card at the end.
  if (column === 'done' || column === 'ready') {
    const last = await Card.findOne({ where: { column }, order: { position: 'DESC' } });
    data.position = (last?.position ?? -1) + 1;
  }
  const { cardService } = await import('./card');
  return cardService.updateCard(cardId, data);
}

// Prompt uploads land in the backend's /tmp, but the agent runs on the card's
// node. Stage the bytes there — same mechanism as initial card attachments —
// so the path embedded in the prompt exists wherever the session runs.
async function stagePromptFiles(client: OrcdClient, cardId: number, files: FileRef[]): Promise<FileRef[]> {
  const uploadRoot = `${resolve('/tmp/orchestrel-uploads')}${sep}`;
  const stagedRoot = `${resolve('/tmp/orchestrel-attachments')}${sep}`;
  const staged: FileRef[] = [];
  for (const f of files) {
    const path = resolve(f.path);
    if (path.startsWith(stagedRoot)) {
      staged.push(f);
      continue;
    }
    if (!path.startsWith(uploadRoot)) {
      throw new CardExecutionError(422, 'invalid_attachment', `Invalid attachment path: ${f.path}`);
    }
    staged.push(await client.stageFile({ cardId, file: f, bytes: readFileSync(path) }));
    rmSync(path, { force: true });
  }
  return staged;
}

async function sendPrompt(
  cardId: number,
  message: string,
  files?: FileRef[],
  author: OrcdAuthor = SYSTEM_AUTHOR,
): Promise<Card> {
  // A prompt reopens a card from any column, including done/archive: the
  // explicit prompt is what pulls it back into play.
  const { card, client } = await cardAndClient(cardId);

  const staged = files?.length ? await stagePromptFiles(client, cardId, files) : [];
  const prompt = buildPromptWithFiles(message, staged);
  card.promptsSent = (card.promptsSent ?? 0) + 1;

  if (card.sessionId && client.isActive(card.sessionId)) {
    trackSession(cardId, card.sessionId);
    // Carry the current card effort so the active session re-syncs its
    // thinking level before this prompt (see orcd run()).
    client.message(card.sessionId, prompt, card.thinkingLevel === 'off' ? 'disabled' : card.thinkingLevel, author);
    if (card.column !== 'running') card.column = 'running';
    card.sleepUntil = null;
    card.updatedAt = new Date().toISOString();
    await card.save();
    broadcastUserPrompt(cardId, message);
    console.log(`[session:${cardId}] prompt accepted by active session ${card.sessionId.slice(0, 8)}`);
    return card;
  }

  const prevColumn = card.column;
  // An explicit prompt outranks a pending /sleep: the user wants the card now.
  // Cleared in the same save that moves the card to running, so there is one
  // writer — and restored below if the session cannot start, so a failed prompt
  // does not silently cancel a scheduled wake.
  const prevSleepUntil = card.sleepUntil ?? null;
  markCreatePending(cardId);
  try {
    if (card.column !== 'running') {
      card.column = 'running';
    }
    card.sleepUntil = null;
    card.updatedAt = new Date().toISOString();
    await card.save();

    const cwd = await ensureWorktree(card, client);
    const window = windowForCard(card);
    const sessionId = await client.create({
      prompt,
      cwd,
      provider: card.provider,
      model: card.model,
      sessionId: card.sessionId ?? undefined,
      contextWindow: window,
      summarizeThreshold: card.summarizeThreshold,
      effort: card.thinkingLevel === 'off' ? 'disabled' : card.thinkingLevel,
      author,
      // This backend owns the preference files; send the acting user's copy so the
      // card's node writes it locally and loads it the usual way (see user-prefs.ts).
      preferences: prefsForAuthor(author),
    });

    card.sessionId = sessionId;
    card.contextWindow = window;
    trackSession(cardId, sessionId);
    card.updatedAt = new Date().toISOString();
    await card.save();
    broadcastUserPrompt(cardId, message);
    console.log(`[session:${cardId}] prompt started session ${sessionId.slice(0, 8)}`);
    return card;
  } catch (err) {
    console.error(`[session:${cardId}] prompt submission failed:`, err);
    if (card.column !== prevColumn || card.sleepUntil !== prevSleepUntil) {
      card.column = prevColumn;
      card.sleepUntil = prevSleepUntil;
      card.updatedAt = new Date().toISOString();
      await card.save();
    }
    if (err instanceof CardExecutionError) throw err;
    throw new CardExecutionError(503, 'session_start_failed', err instanceof Error ? err.message : String(err));
  } finally {
    clearCreatePending(cardId);
  }
}

export async function stopCardExecution(cardId: number): Promise<Card> {
  const { card, client } = await cardAndClient(cardId);
  if (!card.sessionId || !client.isActive(card.sessionId)) {
    throw new CardExecutionError(409, 'card_not_running', `Card ${cardId} has no active turn`);
  }
  client.cancel(card.sessionId);
  return card;
}

export async function rewindCardLastUser(cardId: number, target: RewindTarget): Promise<void> {
  const card = await Card.findOneBy({ id: cardId });
  if (!card) throw new CardExecutionError(404, 'card_not_found', `Card ${cardId} not found`);
  if (card.sessionId) {
    const { client } = await cardAndClient(cardId);
    if (client.isActive(card.sessionId)) trackSession(cardId, card.sessionId);
    const cwd = card.sessionCwd ?? (await ensureWorktree(card, client));
    await client.rewindLastUser(card.sessionId, cwd, target);
  }
  messageBus.publish(`card:${cardId}:sdk`, { type: 'transcript_rewound' });
}

export async function compactCardSession(cardId: number): Promise<Card> {
  const { card, client } = await cardAndClient(cardId);
  if (!card.sessionId) throw new CardExecutionError(409, 'session_not_found', `Card ${cardId} has no session`);

  const cwd = await ensureWorktree(card, client);
  trackSession(cardId, card.sessionId);
  client.compact({
    sessionId: card.sessionId,
    cwd,
    provider: card.provider,
    model: card.model,
    contextWindow: windowForCard(card),
    summarizeThreshold: card.summarizeThreshold,
  });
  return card;
}
