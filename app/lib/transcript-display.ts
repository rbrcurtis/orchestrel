import type { TranscriptState } from '../../src/shared/transcript-sync';
import { MessageAccumulator } from './message-accumulator';
import type { HistoryMessage } from './sdk-types';

// The live window a repaint renders. The replica already trims its own state to the
// same size, so this only bounds a state that arrived untrimmed.
const LIVE_RECORD_LIMIT = 120;

function historyRecordId(entryId: string, part: number): string {
  return `${entryId}:${part}`;
}

function entryIdOf(message: HistoryMessage): string {
  return message.uuid.split(':')[0];
}

/**
 * The history a live window does not cover: every record before the first one whose
 * entry the replica already renders. Records from that entry on are the live region,
 * so keeping them would show the same turn twice.
 */
export function historyBeforeLive(history: HistoryMessage[], live: TranscriptState | undefined): HistoryMessage[] {
  if (!live || live.baseline.length === 0) return history;
  const covered = new Set(live.baseline.map((entry) => entry.entryId));
  const index = history.findIndex((message) => covered.has(entryIdOf(message)));
  return index < 0 ? history : history.slice(0, index);
}

/** Replace the transcript with a history window. Returns the row count it produced. */
export function renderTranscriptHistory(accumulator: MessageAccumulator, history: HistoryMessage[]): number {
  accumulator.clear();
  for (const message of history) accumulator.handleHistoryMessage(message);
  accumulator.flushHistory();
  return accumulator.conversation.length;
}

/** Append the live window below whatever the transcript already holds. */
export function appendTranscriptLive(accumulator: MessageAccumulator, state: TranscriptState): void {
  const records = [
    ...state.baseline.flatMap((entry) =>
      entry.messages.map((message, part) => ({ id: historyRecordId(entry.entryId, part), message })),
    ),
    ...state.overlay.map((entry) => ({ id: entry.lifecycleId, message: entry.message })),
  ].slice(-LIVE_RECORD_LIMIT);
  for (const { id, message } of records) {
    const base = {
      uuid: id,
      session_id: '',
      parent_tool_use_id: null,
      timestamp: 'timestamp' in message ? message.timestamp : undefined,
    };
    if (message.role === 'user') {
      accumulator.handleHistoryMessage({
        ...base,
        type: 'user',
        message: { role: 'user', content: message.content },
      } as HistoryMessage);
    } else if (message.role === 'assistant') {
      accumulator.handleHistoryMessage({
        ...base,
        type: 'assistant',
        message: {
          role: 'assistant',
          model: message.model,
          content: message.content.map((block) =>
            block.type === 'toolCall'
              ? { type: 'tool_use', id: block.id, name: block.name, input: block.arguments }
              : block,
          ),
        },
      } as HistoryMessage);
    } else if (message.role === 'toolResult') {
      accumulator.handleHistoryMessage({
        ...base,
        type: 'user',
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: message.toolCallId,
              content: message.content,
              is_error: message.isError,
            },
          ],
        },
      } as HistoryMessage);
    } else if (message.role === 'compactionSummary') {
      accumulator.handleHistoryMessage({ ...base, type: 'system', subtype: 'compact_boundary' } as HistoryMessage);
    }
  }
  // A streamed turn still has messages in flight, so its result row waits for the
  // paint that arrives once the overlay drains.
  if (state.overlay.length === 0) accumulator.flushHistory();
}
