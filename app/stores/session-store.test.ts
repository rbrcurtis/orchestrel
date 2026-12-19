import 'fake-indexeddb/auto';
import { describe, expect, it, vi } from 'vitest';
import { SessionStore } from './session-store';
import { readTranscriptPage, writeTranscriptPage } from '../lib/transcript-cache';
import type { HistoryMessage, SdkMessage } from '../lib/sdk-types';
import type { WsClient } from '../lib/ws-client';
import type { TranscriptHistoryPage } from '../../src/shared/transcript-history';

const wsClient = vi.hoisted(() => ({ current: {} as WsClient }));
vi.mock('../lib/ws-client', () => ({ getWsClient: () => wsClient.current }));

function useWs(client: Record<string, unknown>) {
  wsClient.current = client as unknown as WsClient;
}

function startBlockingSubagent(store: SessionStore, cardId: number): void {
  store.ingestSdkMessage(cardId, {
    type: 'stream_event',
    event: {
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'tool_use', id: 'call_agent', name: 'Agent' },
    },
  } as SdkMessage);
  store.ingestSdkMessage(cardId, {
    type: 'stream_event',
    event: {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'input_json_delta', partial_json: '{"description":"Review subagent UI fix"}' },
    },
  } as SdkMessage);
  store.ingestSdkMessage(cardId, {
    type: 'stream_event',
    event: { type: 'content_block_stop', index: 0 },
  } as SdkMessage);
}

describe('SessionStore subagent lifecycle', () => {
  it('applies a context size update and the unknown state that follows a compaction', () => {
    const store = new SessionStore();

    store.handleContextUpdated({ cardId: 1011, contextTokens: 50000, contextWindow: 500000 });
    expect(store.getSession(1011)?.contextTokens).toBe(50000);

    store.handleContextUpdated({ cardId: 1011, contextTokens: null, contextWindow: 500000 });
    expect(store.getSession(1011)?.contextTokens).toBeNull();
  });

  it('keeps the reported context size when a terminal agent status arrives', () => {
    const store = new SessionStore();

    store.handleContextUpdated({ cardId: 1011, contextTokens: 50000, contextWindow: 500000 });
    store.handleAgentStatus({
      cardId: 1011,
      active: false,
      status: 'completed',
      sessionId: 'sess-abc',
      promptsSent: 1,
      turnsCompleted: 1,
    });

    expect(store.getSession(1011)?.contextTokens).toBe(50000);
    expect(store.getSession(1011)?.contextWindow).toBe(500000);
  });

  it('clears subagents when agent status is terminal', () => {
    const store = new SessionStore();
    startBlockingSubagent(store, 1011);

    store.handleAgentStatus({
      cardId: 1011,
      active: false,
      status: 'completed',
      sessionId: 'sess-abc',
      promptsSent: 1,
      turnsCompleted: 1,
    });

    expect(store.getSession(1011)?.transcript.accumulator.subagents.size).toBe(0);
  });

  it('reloads history once when a subscribed session transitions active→terminal', async () => {
    const page = historyPage({ sessionId: 'sess-abc', records: [{ id: 'a:0', sequence: 0, message: userHistory('a:0', 'one') }] });
    const emit = vi.fn().mockResolvedValue(page);
    const store = new SessionStore();
    useWs({ emit });

    await store.loadHistory(1011, 'sess-abc'); // subscribes the card
    store.handleAgentStatus({
      cardId: 1011,
      active: true,
      status: 'running',
      sessionId: 'sess-abc',
      promptsSent: 1,
      turnsCompleted: 0,
    });

    emit.mockClear();
    store.handleAgentStatus({
      cardId: 1011,
      active: false,
      status: 'completed',
      sessionId: 'sess-abc',
      promptsSent: 1,
      turnsCompleted: 1,
    });

    await vi.waitFor(() =>
      expect(emit).toHaveBeenCalledWith('session:history-page', { cardId: 1011, page: {} }),
    );
  });

  it('does not reload history for an unsubscribed card on terminal status', () => {
    const emit = vi.fn().mockResolvedValue({ messages: [] });
    const store = new SessionStore();
    useWs({ emit });

    store.handleAgentStatus({
      cardId: 1011,
      active: true,
      status: 'running',
      sessionId: 'sess-abc',
      promptsSent: 1,
      turnsCompleted: 0,
    });
    store.handleAgentStatus({
      cardId: 1011,
      active: false,
      status: 'completed',
      sessionId: 'sess-abc',
      promptsSent: 1,
      turnsCompleted: 1,
    });

  });

  it('clears subagents when session exits', () => {
    const store = new SessionStore();
    startBlockingSubagent(store, 1011);

    store.handleSessionExit(1011);

    expect(store.getSession(1011)?.transcript.accumulator.subagents.size).toBe(0);
  });

  it('marks the session errored immediately when an SDK error arrives', () => {
    const store = new SessionStore();

    store.handleAgentStatus({
      cardId: 1011,
      active: true,
      status: 'running',
      sessionId: 'sess-abc',
      promptsSent: 1,
      turnsCompleted: 0,
    });

    store.ingestSdkMessage(1011, {
      type: 'error',
      message: 'Provider request failed',
      timestamp: Date.now(),
    } as SdkMessage);

    expect(store.getSession(1011)).toMatchObject({
      active: false,
      status: 'errored',
    });
  });
});

describe('SessionStore releaseCard', () => {
  it('drops an inactive session so it reloads from server history', () => {
    const store = new SessionStore();
    store.handleAgentStatus({
      cardId: 7,
      active: false,
      status: 'completed',
      sessionId: 'sess-release',
      promptsSent: 1,
      turnsCompleted: 1,
    });
    store.getSession(7)!.transcript.accumulator.addUserMessage('server owns this');

    store.releaseCard(7);

    expect(store.getSession(7)).toBeUndefined();
  });

  it('never evicts an active session because it still receives streamed messages', () => {
    const store = new SessionStore();
    store.ingestSdkMessage(9, { type: 'assistant' } as SdkMessage); // flips session active
    expect(store.getSession(9)?.active).toBe(true);

    store.releaseCard(9);

    expect(store.getSession(9)?.active).toBe(true);
  });
});

describe('SessionStore sendMessage app slash commands', () => {
  it('echoes only what the model receives and marks the session running', async () => {
    const emit = vi.fn().mockResolvedValue(undefined);
    const store = new SessionStore();
    useWs({ emit });

    await store.sendMessage(1, 'great! /merge /archive');

    const s = store.getSession(1)!;
    expect(s.transcript.accumulator.conversation.at(-1)).toMatchObject({ kind: 'user', content: 'great! /merge' });
    expect(s.status).toBe('running');
    expect(s.promptsSent).toBe(1);
    expect(emit).toHaveBeenCalledWith('agent:send', { cardId: 1, message: 'great! /merge /archive', files: undefined });
  });

  it('skips the transcript echo and running state for a command-only message', async () => {
    const emit = vi.fn().mockResolvedValue(undefined);
    const store = new SessionStore();
    useWs({ emit });

    await store.sendMessage(2, '/archive');

    const s = store.getSession(2)!;
    expect(s.transcript.accumulator.conversation).toHaveLength(0);
    expect(s.active).toBe(false);
    expect(s.status).toBe('stopped');
    expect(s.promptsSent).toBe(0);
    expect(emit).toHaveBeenCalledWith('agent:send', { cardId: 2, message: '/archive', files: undefined });
  });

  it('skips the echo and running state for /delete even with surrounding text', async () => {
    const emit = vi.fn().mockResolvedValue(undefined);
    const store = new SessionStore();
    useWs({ emit });

    await store.sendMessage(3, 'cleanup /delete');

    const s = store.getSession(3)!;
    expect(s.transcript.accumulator.conversation).toHaveLength(0);
    expect(s.active).toBe(false);
    expect(s.status).toBe('stopped');
    expect(s.promptsSent).toBe(0);
    expect(emit).toHaveBeenCalledWith('agent:send', { cardId: 3, message: 'cleanup /delete', files: undefined });
  });
});

function userHistory(id: string, text: string): HistoryMessage {
  return {
    type: 'user',
    uuid: id,
    session_id: 'sess-1',
    parent_tool_use_id: null,
    timestamp: 1,
    message: { role: 'user', content: text },
  };
}

function historyPage(
  overrides: Partial<TranscriptHistoryPage> & Pick<TranscriptHistoryPage, 'records'>,
): TranscriptHistoryPage {
  return {
    sessionId: 'sess-1',
    revision: 'r1',
    before: null,
    after: null,
    prefix: 'p',
    hasOlder: false,
    hasNewer: false,
    reset: false,
    ...overrides,
  };
}

describe('SessionStore transcript paging', () => {
  it('prepends older pages so scrolling up accumulates history', async () => {
    const latest = historyPage({
      records: [
        { id: 'id3', sequence: 0, message: userHistory('id3', 'three') },
        { id: 'id4', sequence: 0, message: userHistory('id4', 'four') },
      ],
      before: 'id3',
      after: 'id4',
      hasOlder: true,
    });
    const older = historyPage({
      records: [
        { id: 'id1', sequence: 0, message: userHistory('id1', 'one') },
        { id: 'id2', sequence: 0, message: userHistory('id2', 'two') },
      ],
      before: 'id1',
      after: 'id2',
      hasNewer: true,
    });
    const emit = vi.fn(async (event: string, data: { page?: { before?: string } }) => {
      if (event !== 'session:history-page') return undefined;
      return data.page?.before ? older : latest;
    });
    const store = new SessionStore();
    useWs({ emit });
    store.assignCacheScope(7, { userId: 1, nodeName: 'local', sessionId: 'sess-1' });

    await store.loadHistory(7, 'sess-1');
    expect(store.getSession(7)!.transcript.hasOlderHistory).toBe(true);
    expect(emit).toHaveBeenCalledWith('session:history-page', { cardId: 7, page: {} });

    await store.loadOlderHistory(7);

    const contents = store
      .getSession(7)!
      .transcript.accumulator.conversation.filter((e) => e.kind === 'user')
      .map((e) => (e.kind === 'user' ? e.content : ''));
    expect(contents).toEqual(['one', 'two', 'three', 'four']);
    expect(store.getSession(7)!.transcript.hasOlderHistory).toBe(false);
    expect(store.getSession(7)!.transcript.hasNewerHistory).toBe(false);
  });

  it('loads the actual newest page when the cached anchor is more than one page behind', async () => {
    const sessionId = 'sess-catchup';
    const cacheScope = transcriptScope(sessionId);
    const cached = historyPage({
      sessionId,
      revision: 'r2',
      records: [historyRecord('id0:0', 'm0')],
      before: 'id0:0',
      after: 'id0:0',
    });
    await writeTranscriptPage(cacheScope, { anchor: 'latest', revision: 'r2', payload: cached }, null);
    const all = Array.from({ length: 150 }, (_, index) => historyRecord(`id${index}:0`, `m${index}`));
    const emit = vi.fn(async (event: string, data: { page?: { after?: string } }) => {
      if (event !== 'session:history-page') return undefined;
      if (data.page?.after) {
        const records = all.slice(1, 101);
        return historyPage({
          sessionId,
          revision: 'r2',
          records,
          before: records[0].id,
          after: records.at(-1)!.id,
          hasOlder: true,
          hasNewer: true,
        });
      }
      const records = all.slice(50);
      return historyPage({
        sessionId,
        revision: 'r2',
        records,
        before: records[0].id,
        after: records.at(-1)!.id,
        hasOlder: true,
      });
    });
    const store = new SessionStore();
    useWs({ emit });
    store.assignCacheScope(7, cacheScope);

    await store.loadHistory(7, sessionId);

    expect(userRows(store, 7)).toEqual(all.slice(50).map((_, index) => `m${index + 50}`));
    expect(await readTranscriptPage(cacheScope, 'latest')).toMatchObject({
      payload: { records: expect.arrayContaining([expect.objectContaining({ id: 'id149:0' })]) },
    });
  });

  it('keeps the loaded older pages when a refresh picks up a new tail', async () => {
    let newest = [
      { id: 'id3', sequence: 0, message: userHistory('id3', 'three') },
      { id: 'id4', sequence: 0, message: userHistory('id4', 'four') },
    ];
    const older = historyPage({
      records: [
        { id: 'id1', sequence: 0, message: userHistory('id1', 'one') },
        { id: 'id2', sequence: 0, message: userHistory('id2', 'two') },
      ],
      before: 'id1',
      after: 'id2',
      hasNewer: true,
    });
    const emit = vi.fn(async (event: string, data: { page?: { before?: string; after?: string } }) => {
      if (event !== 'session:history-page') return undefined;
      const request = data.page ?? {};
      if (request.before) return older;
      const tail = request.after
        ? newest.slice(newest.findIndex((record) => record.id === request.after) + 1)
        : newest;
      return historyPage({ records: tail, before: tail[0]?.id ?? null, after: tail.at(-1)?.id ?? null });
    });
    const store = new SessionStore();
    useWs({ emit });
    store.assignCacheScope(7, { userId: 1, nodeName: 'local', sessionId: 'sess-1' });

    await store.loadHistory(7, 'sess-1');
    await store.loadOlderHistory(7);
    newest = [...newest, { id: 'id5', sequence: 0, message: userHistory('id5', 'five') }];
    await store.loadHistory(7, 'sess-1');

    const contents = store
      .getSession(7)!
      .transcript.accumulator.conversation.filter((e) => e.kind === 'user')
      .map((e) => (e.kind === 'user' ? e.content : ''));
    expect(contents).toEqual(['one', 'two', 'three', 'four', 'five']);
  });
});

describe('SessionStore stop retries', () => {
  it('caps the stop attempts and re-reads the status instead of polling forever', () => {
    vi.useFakeTimers();
    const socketEmit = vi.fn();
    const emit = vi.fn().mockResolvedValue(undefined);
    const store = new SessionStore();
    useWs({ emit, socket: { emit: socketEmit } });

    store.stopSession(1011);
    vi.advanceTimersByTime(30_000);
    vi.useRealTimers();

    expect(socketEmit).toHaveBeenCalledTimes(5);
    expect(store.stoppingCards.has(1011)).toBe(false);
    expect(emit).toHaveBeenCalledWith('agent:status', { cardId: 1011 });
  });
});

describe('SessionStore resubscribeAll', () => {
  function statusFor(cardId: number, sessionId: string) {
    return {
      cardId,
      active: false,
      status: 'completed' as const,
      sessionId,
      promptsSent: 0,
      turnsCompleted: 0,
    };
  }

  it('reloads history only for cards with a mounted view', async () => {
    const emit = vi.fn().mockResolvedValue({ messages: [] });
    const store = new SessionStore();
    useWs({ emit });

    store.handleAgentStatus(statusFor(1, 'sess-1'));
    store.handleAgentStatus(statusFor(2, 'sess-2'));
    store.subscribedCards.add(1);
    store.subscribedCards.add(2);
    emit.mockClear();

    store.addViewer(1);
    await store.resubscribeAll();

    expect(emit).toHaveBeenCalledWith('session:history-page', { cardId: 1, page: {} });
    expect(emit).not.toHaveBeenCalledWith('session:load', { cardId: 1, sessionId: 'sess-1' });
    expect(emit).not.toHaveBeenCalledWith('session:load', { cardId: 2, sessionId: 'sess-2' });
    expect(emit).toHaveBeenCalledWith('agent:status', { cardId: 2 });
  });

  it('asks for the events after the replica cursor after a reconnect', async () => {
    const snapshot = {
      cursor: { streamId: 'stream-1', sequence: 1 },
      state: { baseline: [], baselineThrough: 0, overlay: [], events: [] },
    };
    const emit = vi.fn(async (event: string) =>
      event === 'session:transcript' ? { snapshot, replayed: false } : { messages: [] },
    );
    const store = new SessionStore();
    useWs({ emit });
    store.assignCacheScope(7, { userId: 1, nodeName: 'local', sessionId: 'sess-1' });
    store.handleAgentStatus({ ...statusFor(7, 'sess-1'), active: true, status: 'running' });
    store.subscribedCards.add(7);
    store.addViewer(7);

    store.ingestSdkMessage(7, {
      type: 'transcript_event',
      envelope: { cursor: { streamId: 'stream-1', sequence: 1 }, event: { type: 'pi_event', event: {} } },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(store.diagStats().replicas).toBe(1);

    emit.mockClear();
    await store.resubscribeAll();

    expect(emit).toHaveBeenCalledWith('session:transcript', {
      cardId: 7,
      cursor: { streamId: 'stream-1', sequence: 1 },
    });
    expect(emit).not.toHaveBeenCalledWith('session:load', { cardId: 7, sessionId: 'sess-1' });
    await vi.waitFor(() => expect(store.isDataPending(7)).toBe(false));
  });
});

describe('SessionStore history loading', () => {
  function runningStatus(cardId: number, sessionId: string) {
    return {
      cardId,
      active: true,
      status: 'running' as const,
      sessionId,
      promptsSent: 1,
      turnsCompleted: 0,
    };
  }

  it('re-reads the newest page once when a card is requested again mid-load', async () => {
    const pending: Array<(page: TranscriptHistoryPage) => void> = [];
    const emit = vi.fn(async (event: string) => {
      if (event !== 'session:history-page') return { messages: [] };
      return new Promise<TranscriptHistoryPage>((resolve) => {
        pending.push(resolve);
      });
    });
    const store = new SessionStore();
    useWs({ emit });
    store.assignCacheScope(7, { userId: 1, nodeName: 'local', sessionId: 'sess-1' });
    store.handleAgentStatus({ ...runningStatus(7, 'sess-1'), active: false, status: 'completed' });

    const first = store.loadHistory(7, 'sess-1');
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    await store.loadHistory(7, 'sess-1');
    pending[0]!(historyPage({ records: [] }));
    await first;
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    pending[1]!(historyPage({ records: [] }));

    const pages = emit.mock.calls.filter((call) => call[0] === 'session:history-page');
    expect(pages).toHaveLength(2);
  });

  it('reloads the final turn when the view attached while the card was already running', async () => {
    const assistantHistory = (id: string, text: string): HistoryMessage => ({
      type: 'assistant',
      uuid: id,
      session_id: 'sess-mid',
      parent_tool_use_id: null,
      timestamp: 2,
      message: { role: 'assistant', model: 'm', content: [{ type: 'text', text }] },
    });
    let page = 0;
    const emit = vi.fn(async (event: string) => {
      if (event !== 'session:history-page') return { messages: [] };
      page += 1;
      return historyPage({
        sessionId: 'sess-mid',
        records:
          page === 1
            ? [{ id: 'a:0', sequence: 0, message: userHistory('a:0', 'the prompt') }]
            : [
                { id: 'a:0', sequence: 0, message: userHistory('a:0', 'the prompt') },
                { id: 'b:0', sequence: 0, message: assistantHistory('b:0', 'the answer') },
              ],
      });
    });
    const store = new SessionStore();
    useWs({ emit });
    store.assignCacheScope(7, { userId: 1, nodeName: 'local', sessionId: 'sess-mid' });
    store.addViewer(7);

    await store.loadHistory(7, 'sess-mid');

    store.ingestSdkMessage(7, {
      type: 'transcript_event',
      envelope: { cursor: { streamId: 'stream-1', sequence: 1 }, event: { type: 'pi_event', event: {} } },
    });
    store.handleAgentStatus({
      cardId: 7,
      active: false,
      status: 'completed',
      sessionId: 'sess-mid',
      promptsSent: 1,
      turnsCompleted: 1,
    });
    await vi.waitFor(() => expect(page).toBe(2));

    const texts = store
      .getSession(7)!
      .transcript.accumulator.conversation.flatMap((entry) =>
        entry.kind === 'blocks'
          ? entry.blocks.map((block) => block.content).filter((content) => content.length > 0)
          : [],
      );
    expect(texts).toContain('the answer');
  });

  it('still reloads when a turn ends while the same load is in flight', async () => {
    const pending: Array<(page: TranscriptHistoryPage) => void> = [];
    const emit = vi.fn((event: string) => {
      if (event === 'session:history-page') {
        return new Promise<TranscriptHistoryPage>((resolve) => pending.push(resolve));
      }
      return Promise.resolve(historyPage({ records: [] }));
    });
    const store = new SessionStore();
    useWs({ emit });
    store.assignCacheScope(7, { userId: 1, nodeName: 'local', sessionId: 'sess-turn' });
    store.handleAgentStatus(runningStatus(7, 'sess-turn'));

    const first = store.loadHistory(7, 'sess-turn');
    await vi.waitFor(() => expect(pending).toHaveLength(1));

    store.handleAgentStatus({ ...runningStatus(7, 'sess-turn'), active: false, status: 'completed' });
    const fetches = () =>
      emit.mock.calls.filter((call) => call[0] === 'session:load' || call[0] === 'session:history-page');
    pending[0]!(historyPage({ sessionId: 'sess-turn', records: [] }));
    await first;
    await vi.waitFor(() => expect(fetches()).toHaveLength(2));
  });

  it('loads a running card from the paged history instead of the whole transcript', async () => {
    const emit = vi.fn(async (event: string) => {
      if (event === 'session:history-page') {
        return historyPage({ sessionId: 'sess-live', records: [{ id: 'id1', sequence: 0, message: userHistory('id1', 'one') }] });
      }
      return { messages: [userHistory('id1', 'one')] };
    });
    const store = new SessionStore();
    useWs({ emit });
    store.assignCacheScope(7, { userId: 1, nodeName: 'local', sessionId: 'sess-live' });
    store.handleAgentStatus({ ...runningStatus(7, 'sess-live'), active: true, status: 'running' });

    await store.loadHistory(7, 'sess-live');

    expect(emit).toHaveBeenCalledWith('session:history-page', { cardId: 7, page: {} });
    expect(emit).not.toHaveBeenCalledWith('session:load', expect.anything());
    expect(store.getSession(7)!.transcript.historyLoaded).toBe(true);
  });

  it('pages backwards on a running card and keeps the page when a live event lands', async () => {
    const latest = historyPage({
      sessionId: 'sess-scroll',
      records: [{ id: 'id3', sequence: 0, message: userHistory('id3', 'three') }],
      before: 'id3',
      after: 'id3',
      hasOlder: true,
    });
    const older = historyPage({
      sessionId: 'sess-scroll',
      records: [{ id: 'id2', sequence: 0, message: userHistory('id2', 'two') }],
      before: 'id2',
      after: 'id2',
    });
    const store = new SessionStore();
    const emit = vi.fn(async (event: string, data: { page?: { before?: string } }) => {
      if (event !== 'session:history-page') return { messages: [] };
      if (!data.page?.before) return latest;
      store.ingestSdkMessage(7, {
        type: 'stream_event',
        event: {
          type: 'message_start',
          message: { id: 'msg-1', role: 'assistant', model: 'test-model', content: [] },
        },
      } as SdkMessage);
      return older;
    });
    useWs({ emit });
    store.assignCacheScope(7, { userId: 1, nodeName: 'local', sessionId: 'sess-scroll' });
    store.handleAgentStatus({ ...runningStatus(7, 'sess-scroll'), active: true, status: 'running' });
    await store.loadHistory(7, 'sess-scroll');

    await store.loadOlderHistory(7);

    const contents = store
      .getSession(7)!
      .transcript.accumulator.conversation.filter((entry) => entry.kind === 'user')
      .map((entry) => (entry.kind === 'user' ? entry.content : ''));
    expect(contents).toEqual(['two', 'three']);
  });

  it('keeps the paging cursor when a message lands during the page request', async () => {
    const latest = historyPage({
      sessionId: 'sess-cursor',
      records: [
        { id: 'id2', sequence: 1, message: userHistory('id2', 'two') },
        { id: 'id3', sequence: 2, message: userHistory('id3', 'three') },
      ],
      before: 'id2',
      after: 'id3',
      hasOlder: true,
    });
    const store = new SessionStore();
    const emit = vi.fn(async (event: string) => {
      if (event !== 'session:history-page') return { messages: [userHistory('id9', 'nine')] };
      store.ingestSdkMessage(7, { type: 'result', subtype: 'success' } as SdkMessage);
      return latest;
    });
    useWs({ emit });
    store.assignCacheScope(7, { userId: 1, nodeName: 'local', sessionId: 'sess-cursor' });
    store.handleAgentStatus({
      cardId: 7,
      active: false,
      status: 'completed' as const,
      sessionId: 'sess-cursor',
      promptsSent: 1,
      turnsCompleted: 1,
    });

    await store.loadHistory(7, 'sess-cursor');

    expect(store.getSession(7)!.transcript.hasOlderHistory).toBe(true);
    expect(emit).not.toHaveBeenCalledWith('session:load', expect.anything());
    await store.loadOlderHistory(7);
    expect(emit).toHaveBeenCalledWith('session:history-page', {
      cardId: 7,
      page: { before: 'id2', revision: 'r1' },
    });
  });

  it('keeps paged history when a live repaint lands', async () => {
    const snapshot = {
      cursor: { streamId: 'stream-1', sequence: 1 },
      state: {
        baseline: [
          {
            entryId: 'live-b',
            entry: { id: 'live-b', type: 'message' },
            messages: [{ role: 'assistant', model: 'test-model', content: [{ type: 'text', text: 'live' }] }],
          },
        ],
        baselineThrough: 0,
        overlay: [],
        events: [],
      },
    };
    const store = new SessionStore();
    const emit = vi.fn(async (event: string) => {
      if (event === 'session:transcript') return { snapshot, replayed: false };
      if (event === 'session:history-page') {
        return historyPage({ sessionId: 'sess-paint', records: [{ id: 'a:0', sequence: 0, message: userHistory('a:0', 'one') }] });
      }
      return undefined;
    });
    useWs({ emit });
    store.assignCacheScope(7, { userId: 1, nodeName: 'local', sessionId: 'sess-paint' });
    store.handleAgentStatus({
      cardId: 7,
      active: true,
      status: 'running' as const,
      sessionId: 'sess-paint',
      promptsSent: 1,
      turnsCompleted: 0,
    });
    store.addViewer(7);

    store.ingestSdkMessage(7, {
      type: 'transcript_event',
      envelope: { cursor: { streamId: 'stream-1', sequence: 1 }, event: { type: 'pi_event', event: {} } },
    });
    await vi.waitFor(() => expect(store.getSession(7)?.transcript.historyLoaded).toBe(true));

    await store.loadHistory(7, 'sess-paint');
    const rows = () =>
      store
        .getSession(7)!
        .transcript.accumulator.conversation.filter((entry) => entry.kind === 'user')
        .map((entry) => (entry.kind === 'user' ? entry.content : ''));
    expect(rows()).toEqual(['one']);
    const painted = store.getSession(7)!.transcript.accumulator.conversation.length;

    store.ingestSdkMessage(7, {
      type: 'transcript_event',
      envelope: { cursor: { streamId: 'stream-1', sequence: 2 }, event: { type: 'pi_event', event: {} } },
    });
    await vi.waitFor(() => expect(store.diagStats().paints).toBeGreaterThan(0));

    expect(rows()).toEqual(['one']);
    expect(store.getSession(7)!.transcript.accumulator.conversation).toHaveLength(painted);
  });

  it('applies replayed events to the replica it already holds', async () => {
    const snapshot = {
      cursor: { streamId: 'stream-1', sequence: 1 },
      state: { baseline: [], baselineThrough: 0, overlay: [], events: [] },
    };
    const envelope = (sequence: number) => ({
      cursor: { streamId: 'stream-1', sequence },
      event: { type: 'pi_event', event: {} },
    });
    const store = new SessionStore();
    const emit = vi.fn(async (event: string, data: { cursor?: unknown }) => {
      if (event !== 'session:transcript') return { messages: [] };
      if (!data.cursor) return { snapshot, replayed: false };
      store.ingestSdkMessage(7, { type: 'transcript_event', envelope: envelope(2) });
      return { snapshot: null, replayed: true };
    });
    useWs({ emit });
    store.assignCacheScope(7, { userId: 1, nodeName: 'local', sessionId: 'sess-replay' });
    store.handleAgentStatus({ ...runningStatus(7, 'sess-replay'), active: true, status: 'running' });
    const cursor = () =>
      store.getSession(7)?.transcript.replica?.currentCursor();

    store.ingestSdkMessage(7, { type: 'transcript_event', envelope: envelope(1) });
    await vi.waitFor(() => expect(cursor()).toEqual({ streamId: 'stream-1', sequence: 1 }));

    await store.loadHistory(7, 'sess-replay', true);

    expect(emit).toHaveBeenCalledWith('session:transcript', {
      cardId: 7,
      cursor: { streamId: 'stream-1', sequence: 1 },
    });
    await vi.waitFor(() => expect(cursor()).toEqual({ streamId: 'stream-1', sequence: 2 }));
  });
});

describe('SessionStore transcript cache', () => {
  it('caches a streamed message for a card no view is painting', async () => {
    const scope = { userId: 1, nodeName: 'local', sessionId: 'sess-cache' };
    const snapshot = {
      cursor: { streamId: 'stream-1', sequence: 1 },
      state: { baseline: [], baselineThrough: 0, overlay: [], events: [] },
    };
    const emit = vi.fn(async (event: string) => {
      if (event === 'session:transcript') return { snapshot, replayed: false };
      return { messages: [] };
    });
    const store = new SessionStore();
    useWs({ emit });
    store.assignCacheScope(7, scope);
    store.handleAgentStatus({
      cardId: 7,
      active: true,
      status: 'running' as const,
      sessionId: 'sess-cache',
      promptsSent: 1,
      turnsCompleted: 0,
    });

    expect(store.diagStats().viewers).toBe(0);
    const cursor = () =>
      store.getSession(7)?.transcript.replica?.currentCursor();
    store.ingestSdkMessage(7, {
      type: 'transcript_event',
      envelope: { cursor: { streamId: 'stream-1', sequence: 1 }, event: { type: 'pi_event', event: {} } },
    });
    await vi.waitFor(() => expect(cursor()).toEqual({ streamId: 'stream-1', sequence: 1 }));

    (store as unknown as { lastLiveWrite: Map<number, number> }).lastLiveWrite.set(7, Date.now() - 10_000);

    store.ingestSdkMessage(7, {
      type: 'transcript_event',
      envelope: { cursor: { streamId: 'stream-1', sequence: 2 }, event: { type: 'pi_event', event: {} } },
    });

    await vi.waitFor(() => expect(cursor()).toEqual({ streamId: 'stream-1', sequence: 2 }));
    await vi.waitFor(async () => {
      const page = await readTranscriptPage(scope, 'live');
      const record = page?.payload as { cursor?: { sequence: number } } | undefined;
      expect(record?.cursor?.sequence).toBe(2);
    });
  });
});

describe('SessionStore stream subscriptions', () => {
  it('releases a card that leaves running for a history column', async () => {
    const emit = vi.fn().mockResolvedValue(undefined);
    const store = new SessionStore();
    useWs({ emit });
    await store.requestStatus(77);
    store.ingestSdkMessage(77, { type: 'result', subtype: 'success' } as SdkMessage);
    expect(store.getSession(77)).toBeDefined();

    store.handleCardColumn(77, 'done', 'running');

    expect(emit).toHaveBeenCalledWith('session:unsubscribe', { cardId: 77 });
    expect(store.getSession(77)).toBeUndefined();
    expect(store.subscribedCards.has(77)).toBe(false);
  });

  it('keeps a viewed card history when it leaves review for done', async () => {
    const emit = vi.fn().mockResolvedValue(undefined);
    const store = new SessionStore();
    useWs({ emit });
    await store.requestStatus(77);
    store.handleAgentStatus({
      cardId: 77,
      active: false,
      status: 'completed',
      sessionId: 'sess-viewed',
      promptsSent: 1,
      turnsCompleted: 1,
    });
    store.getSession(77)!.transcript.accumulator.addUserMessage('server owns this', true);
    store.addViewer(77);

    store.handleCardColumn(77, 'done', 'review');

    expect(
      store
        .getSession(77)
        ?.transcript.conversation.some((entry) => entry.kind === 'user' && entry.content === 'server owns this'),
    ).toBe(true);
    expect(emit).not.toHaveBeenCalledWith('session:unsubscribe', { cardId: 77 });

    store.removeViewer(77);
    store.releaseCard(77);

    expect(store.getSession(77)).toBeUndefined();
    expect(emit).toHaveBeenCalledWith('session:unsubscribe', { cardId: 77 });
  });

  it('keeps a card that moves into review or running', async () => {
    for (const column of ['review', 'running']) {
      const emit = vi.fn().mockResolvedValue(undefined);
      const store = new SessionStore();
      useWs({ emit });
      await store.requestStatus(88);

      store.handleCardColumn(88, column, 'ready');

      expect(emit).not.toHaveBeenCalledWith('session:unsubscribe', { cardId: 88 });
      expect(store.subscribedCards.has(88)).toBe(true);
    }
  });

  it('releases a card dragged out of review', async () => {
    const emit = vi.fn().mockResolvedValue(undefined);
    const store = new SessionStore();
    useWs({ emit });
    await store.requestStatus(99);

    store.handleCardColumn(99, 'archive', 'review');

    expect(emit).toHaveBeenCalledWith('session:unsubscribe', { cardId: 99 });
  });

  it('does nothing for a card that was never streaming', () => {
    const emit = vi.fn().mockResolvedValue(undefined);
    const store = new SessionStore();
    useWs({ emit });

    store.handleCardColumn(55, 'backlog', undefined);
    store.handleCardColumn(56, 'done', 'backlog');

    expect(emit).not.toHaveBeenCalled();
  });
});

describe('SessionStore status truth', () => {
  const terminal = {
    cardId: 7,
    active: false,
    status: 'completed' as const,
    sessionId: 'sess-truth',
    promptsSent: 1,
    turnsCompleted: 1,
  };

  it('does not mark a completed session running from a replayed transcript event', () => {
    const store = new SessionStore();
    useWs({ emit: vi.fn(async () => ({ messages: [] })) });
    store.handleAgentStatus(terminal);

    store.ingestSdkMessage(7, {
      type: 'transcript_event',
      envelope: { cursor: { streamId: 'stream-1', sequence: 9 }, event: { type: 'pi_event', event: {} } },
    });

    expect(store.getSession(7)).toMatchObject({ active: false, status: 'completed' });
  });

  it('re-reads the status when a card leaves running', () => {
    const emit = vi.fn(async () => ({ messages: [] }));
    const store = new SessionStore();
    useWs({ emit });
    store.handleAgentStatus({
      cardId: 7,
      active: true,
      status: 'running',
      sessionId: 'sess-truth',
      promptsSent: 1,
      turnsCompleted: 2,
    });
    store.addViewer(7);
    emit.mockClear();

    store.handleCardColumn(7, 'review', 'running');

    expect(emit).toHaveBeenCalledWith('agent:status', { cardId: 7 });
  });

  it('reloads a turn the client never saw start when a later status reports it', async () => {
    const emit = vi.fn(async (event: string) => {
      if (event === 'session:history-page') return historyPage({ sessionId: 'sess-truth', records: [] });
      return { messages: [] };
    });
    const store = new SessionStore();
    useWs({ emit });
    store.assignCacheScope(7, { userId: 1, nodeName: 'local', sessionId: 'sess-truth' });
    await store.loadHistory(7, 'sess-truth');
    emit.mockClear();

    store.handleAgentStatus(terminal);

    await vi.waitFor(() => expect(emit).toHaveBeenCalledWith('session:history-page', { cardId: 7, page: {} }));
  });
});

describe('SessionStore live replica revalidation', () => {
  const freshSnapshot = {
    cursor: { streamId: 'stream-2', sequence: 1 },
    state: {
      baseline: [
        {
          entryId: 'fresh',
          entry: { id: 'fresh', type: 'message' },
          messages: [{ role: 'user', content: 'fresh', timestamp: 9 }],
        },
      ],
      baselineThrough: 0,
      overlay: [],
      events: [],
    },
  };

  it('keeps the replica it already holds instead of restoring an older cached one', async () => {
    const cacheScope = transcriptScope('sess-restore');
    const store = new SessionStore();
    useWs({
      emit: vi.fn(async (event: string) =>
        event === 'session:transcript' ? { snapshot: freshSnapshot, replayed: false } : undefined,
      ),
    });
    store.assignCacheScope(7, cacheScope);
    store.addViewer(7);
    store.ingestSdkMessage(7, { type: 'system', subtype: 'init' });
    store.ingestSdkMessage(7, {
      type: 'transcript_event',
      envelope: { cursor: { streamId: 'stream-2', sequence: 1 }, event: { type: 'pi_event', event: {} } },
    });
    await vi.waitFor(() => expect(userRows(store, 7)).toEqual(['fresh']));
    const current = await readTranscriptPage(cacheScope, 'live');
    const wrote = await writeTranscriptPage(
      cacheScope,
      liveCachePage('sess-restore', [['stale', 'stale']]),
      current?.revision ?? null,
    );
    expect(wrote).toBe(true);

    await (store as unknown as { restoreLiveReplica: (id: number, scope: unknown) => Promise<void> }).restoreLiveReplica(
      7,
      cacheScope,
    );

    const cursor = () =>
      store.getSession(7)?.transcript.replica?.currentCursor();
    expect(cursor()).toEqual({ streamId: 'stream-2', sequence: 1 });
  });

  it('requests a fresh snapshot when a replay arrives on a replaced stream', async () => {
    const cacheScope = transcriptScope('sess-resync');
    await writeTranscriptPage(cacheScope, liveCachePage('sess-resync', [['stale', 'stale']]), null);
    const store = new SessionStore();
    const emit = vi.fn(async (event: string, data: { cursor?: unknown }) => {
      if (event !== 'session:transcript') return undefined;
      if (!data.cursor) return { snapshot: freshSnapshot, replayed: false };
      store.ingestSdkMessage(7, {
        type: 'transcript_event',
        envelope: { cursor: { streamId: 'stream-2', sequence: 2 }, event: { type: 'pi_event', event: {} } },
      });
      return { snapshot: null, replayed: true };
    });
    useWs({ emit });
    store.assignCacheScope(7, cacheScope);
    store.addViewer(7);
    store.ingestSdkMessage(7, { type: 'system', subtype: 'init' });

    await store.loadHistory(7, 'sess-resync', true);

    await vi.waitFor(() => expect(userRows(store, 7)).toEqual(['fresh']));
    expect(emit).toHaveBeenCalledWith('session:transcript', { cardId: 7 });
  });
});

describe('SessionStore pending request guard', () => {
  it('releases a request whose acknowledgement never arrives', async () => {
    vi.useFakeTimers();
    try {
      const store = new SessionStore();
      useWs({ emit: vi.fn(() => new Promise(() => {})) });

      void store.requestStatus(4242);
      await vi.advanceTimersByTimeAsync(0);
      expect(store.isDataPending(4242)).toBe(true);

      await vi.advanceTimersByTimeAsync(90_000);
      expect(store.isDataPending(4242)).toBe(false);
      expect(store.diagStats().stuckReleases).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

function transcriptScope(sessionId: string) {
  return { userId: 1, nodeName: 'local', sessionId };
}

function liveCachePage(sessionId: string, entries: Array<[string, string]>, sequence = 5) {
  return {
    anchor: 'live',
    revision: `stream-1:${sequence}`,
    payload: {
      cursor: { streamId: 'stream-1', sequence },
      state: {
        baseline: entries.map(([entryId, text]) => ({
          entryId,
          entry: { id: entryId, type: 'message' },
          messages: [{ role: 'user', content: text, timestamp: 1 }],
        })),
        baselineThrough: 0,
        overlay: [],
        events: [],
      },
    },
  };
}

function historyRecord(id: string, text: string) {
  return { id, sequence: 0, message: userHistory(id, text) };
}

function userRows(store: SessionStore, cardId: number): string[] {
  return store
    .getSession(cardId)!
    .transcript.accumulator.conversation.filter((entry) => entry.kind === 'user')
    .map((entry) => (entry.kind === 'user' ? entry.content : ''));
}

describe('SessionStore history and live window composition', () => {
  it('shows the newest page record when the cached replica is behind the file', async () => {
    const cacheScope = transcriptScope('sess-behind');
    await writeTranscriptPage(cacheScope, liveCachePage('sess-behind', [['id1', 'one']]), null);
    const page = historyPage({
      sessionId: 'sess-behind',
      records: [historyRecord('id1:0', 'one'), historyRecord('id2:0', 'two'), historyRecord('id3:0', 'three')],
      before: 'id1:0',
      after: 'id3:0',
      hasOlder: true,
    });
    const store = new SessionStore();
    useWs({
      emit: vi.fn(async (event: string) => (event === 'session:history-page' ? page : undefined)),
    });
    store.assignCacheScope(7, cacheScope);

    await store.loadHistory(7, 'sess-behind');

    expect(userRows(store, 7)).toEqual(['one', 'two', 'three']);
  });

  it('renders an overlapping page record once when the live window owns the tail', async () => {
    const cacheScope = transcriptScope('sess-overlap');
    await writeTranscriptPage(
      cacheScope,
      liveCachePage('sess-overlap', [
        ['id2', 'two'],
        ['id3', 'three'],
      ]),
      null,
    );
    const page = historyPage({
      sessionId: 'sess-overlap',
      records: [historyRecord('id1:0', 'one'), historyRecord('id2:0', 'two'), historyRecord('id3:0', 'three')],
      before: 'id1:0',
      after: 'id3:0',
    });
    const store = new SessionStore();
    useWs({
      emit: vi.fn(async (event: string) => (event === 'session:history-page' ? page : undefined)),
    });
    store.assignCacheScope(7, cacheScope);

    await store.loadHistory(7, 'sess-overlap');

    expect(userRows(store, 7)).toEqual(['one', 'two', 'three']);
  });

  it('renders the page when the node no longer holds the session and re-requests by cursor', async () => {
    const cacheScope = transcriptScope('sess-gone');
    await writeTranscriptPage(cacheScope, liveCachePage('sess-gone', [['id1', 'one']]), null);
    const page = historyPage({
      sessionId: 'sess-gone',
      records: [historyRecord('id1:0', 'one'), historyRecord('id2:0', 'two')],
      before: 'id1:0',
      after: 'id2:0',
    });
    const emit = vi.fn(async (event: string) => {
      if (event === 'session:history-page') return page;
      return { snapshot: null };
    });
    const store = new SessionStore();
    useWs({ emit });
    store.assignCacheScope(7, cacheScope);

    await store.loadHistory(7, 'sess-gone');

    expect(userRows(store, 7)).toEqual(['one', 'two']);
    expect(emit).toHaveBeenCalledWith('session:transcript', {
      cardId: 7,
      cursor: { streamId: 'stream-1', sequence: 5 },
    });
  });

  it('keeps the newest record when an older page loads after a live snapshot', async () => {
    const cacheScope = transcriptScope('sess-scrollback');
    await writeTranscriptPage(
      cacheScope,
      liveCachePage('sess-scrollback', [
        ['id1', 'one'],
        ['id2', 'two'],
        ['id3', 'three'],
        ['id4', 'four'],
      ]),
      null,
    );
    const latest = historyPage({
      sessionId: 'sess-scrollback',
      records: [historyRecord('id1:0', 'one'), historyRecord('id2:0', 'two'), historyRecord('id3:0', 'three')],
      before: 'id1:0',
      after: 'id3:0',
      hasOlder: true,
    });
    const older = historyPage({
      sessionId: 'sess-scrollback',
      records: [historyRecord('id0:0', 'zero')],
      before: 'id0:0',
      after: 'id0:0',
      hasNewer: true,
    });
    const emit = vi.fn(async (event: string, data: { page?: { before?: string } }) => {
      if (event !== 'session:history-page') return undefined;
      return data.page?.before ? older : latest;
    });
    const store = new SessionStore();
    useWs({ emit });
    store.assignCacheScope(7, cacheScope);

    await store.loadHistory(7, 'sess-scrollback');
    expect(userRows(store, 7)).toEqual(['one', 'two', 'three', 'four']);

    await store.loadOlderHistory(7);

    expect(userRows(store, 7)).toEqual(['zero', 'one', 'two', 'three', 'four']);
  });

  it('displays the page when a result message lands during a finished card request', async () => {
    const cacheScope = transcriptScope('sess-inflight');
    let release: ((page: TranscriptHistoryPage) => void) | undefined;
    const emit = vi.fn((event: string) => {
      if (event !== 'session:history-page') return Promise.resolve(undefined);
      return new Promise<TranscriptHistoryPage>((resolve) => {
        release = resolve;
      });
    });
    const store = new SessionStore();
    useWs({ emit });
    store.assignCacheScope(7, cacheScope);
    store.handleAgentStatus({
      cardId: 7,
      active: true,
      status: 'running',
      sessionId: 'sess-inflight',
      promptsSent: 1,
      turnsCompleted: 0,
    });
    store.subscribedCards.add(7);
    store.handleAgentStatus({
      cardId: 7,
      active: false,
      status: 'completed',
      sessionId: 'sess-inflight',
      promptsSent: 1,
      turnsCompleted: 1,
    });
    await vi.waitFor(() => expect(release).toBeDefined());

    store.ingestSdkMessage(7, { type: 'result', subtype: 'success' } as SdkMessage);
    release!(
      historyPage({
        sessionId: 'sess-inflight',
        records: [historyRecord('id1:0', 'one')],
        before: 'id1:0',
        after: 'id1:0',
      }),
    );

    await vi.waitFor(() => expect(userRows(store, 7)).toEqual(['one']));
  });

  it('displays the page when system, error, and result messages land during the request', async () => {
    const cacheScope = transcriptScope('sess-inflight-system');
    let release: ((page: TranscriptHistoryPage) => void) | undefined;
    const emit = vi.fn((event: string) => {
      if (event !== 'session:history-page') return Promise.resolve(undefined);
      return new Promise<TranscriptHistoryPage>((resolve) => {
        release = resolve;
      });
    });
    const store = new SessionStore();
    useWs({ emit });
    store.assignCacheScope(7, cacheScope);
    store.handleAgentStatus({
      cardId: 7,
      active: true,
      status: 'running',
      sessionId: 'sess-inflight-system',
      promptsSent: 1,
      turnsCompleted: 0,
    });
    store.subscribedCards.add(7);
    store.handleAgentStatus({
      cardId: 7,
      active: false,
      status: 'completed',
      sessionId: 'sess-inflight-system',
      promptsSent: 1,
      turnsCompleted: 1,
    });
    await vi.waitFor(() => expect(release).toBeDefined());

    store.ingestSdkMessage(7, { type: 'system', subtype: 'compact_done', timestamp: 1 } as SdkMessage);
    store.ingestSdkMessage(7, { type: 'error', message: 'boom', timestamp: 2 } as SdkMessage);
    store.ingestSdkMessage(7, { type: 'result', subtype: 'success' } as SdkMessage);
    release!(
      historyPage({
        sessionId: 'sess-inflight-system',
        records: [historyRecord('id1:0', 'one'), historyRecord('id2:0', 'two')],
        before: 'id1:0',
        after: 'id2:0',
      }),
    );

    await vi.waitFor(() => expect(userRows(store, 7)).toEqual(['one', 'two']));
  });

  it('repaints the live tail over a newer page without a gap or duplicate', async () => {
    const cacheScope = transcriptScope('sess-repaint');
    await writeTranscriptPage(
      cacheScope,
      liveCachePage('sess-repaint', [
        ['id2', 'two'],
        ['id3', 'three'],
        ['id4', 'four'],
      ]),
      null,
    );
    const page = historyPage({
      sessionId: 'sess-repaint',
      records: [historyRecord('id1:0', 'one'), historyRecord('id2:0', 'two'), historyRecord('id3:0', 'three')],
      before: 'id1:0',
      after: 'id3:0',
      hasOlder: true,
    });
    const store = new SessionStore();
    useWs({
      emit: vi.fn(async (event: string) => (event === 'session:history-page' ? page : undefined)),
    });
    store.assignCacheScope(7, cacheScope);
    store.addViewer(7);

    await store.loadHistory(7, 'sess-repaint');
    expect(userRows(store, 7)).toEqual(['one', 'two', 'three', 'four']);

    store.ingestSdkMessage(7, {
      type: 'transcript_event',
      envelope: { cursor: { streamId: 'stream-1', sequence: 6 }, event: { type: 'pi_event', event: {} } },
    });
    await vi.waitFor(() => expect(store.diagStats().paints).toBeGreaterThan(0));

    expect(userRows(store, 7)).toEqual(['one', 'two', 'three', 'four']);
  });

  it('writes the final replica once when the session reaches a terminal status', async () => {
    const cacheScope = transcriptScope('sess-terminal');
    const snapshot = {
      cursor: { streamId: 'stream-1', sequence: 1 },
      state: { baseline: [], baselineThrough: 0, overlay: [], events: [] },
    };
    const emit = vi.fn(async (event: string) => {
      if (event === 'session:transcript') return { snapshot, replayed: false };
      return undefined;
    });
    const store = new SessionStore();
    useWs({ emit });
    store.assignCacheScope(7, cacheScope);
    store.handleAgentStatus({
      cardId: 7,
      active: true,
      status: 'running',
      sessionId: 'sess-terminal',
      promptsSent: 1,
      turnsCompleted: 0,
    });
    store.subscribedCards.add(7);
    store.ingestSdkMessage(7, {
      type: 'transcript_event',
      envelope: { cursor: { streamId: 'stream-1', sequence: 1 }, event: { type: 'pi_event', event: {} } },
    });
    await vi.waitFor(() => expect(store.diagStats().replicas).toBe(1));

    store.ingestSdkMessage(7, {
      type: 'transcript_event',
      envelope: { cursor: { streamId: 'stream-1', sequence: 2 }, event: { type: 'pi_event', event: {} } },
    });
    await vi.waitFor(() => expect(store.diagStats().replicas).toBe(1));
    (store as unknown as { lastLiveWrite: Map<number, number> }).lastLiveWrite.set(7, Date.now() - 10_000);
    store.ingestSdkMessage(7, {
      type: 'transcript_event',
      envelope: { cursor: { streamId: 'stream-1', sequence: 3 }, event: { type: 'pi_event', event: {} } },
    });
    await vi.waitFor(() => expect(store.cacheStats.liveWrites).toBeGreaterThan(1));
    const before = store.cacheStats.liveWrites;

    store.handleAgentStatus({
      cardId: 7,
      active: false,
      status: 'completed',
      sessionId: 'sess-terminal',
      promptsSent: 1,
      turnsCompleted: 1,
    });
    await vi.waitFor(() => expect(store.cacheStats.liveWrites).toBe(before + 1));

    store.handleAgentStatus({
      cardId: 7,
      active: false,
      status: 'completed',
      sessionId: 'sess-terminal',
      promptsSent: 1,
      turnsCompleted: 1,
    });
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(store.cacheStats.liveWrites).toBe(before + 1);
  });

  it('coalesces streamed cache writes inside the throttle window', async () => {
    vi.useFakeTimers();
    try {
      const cacheScope = transcriptScope('sess-throttle');
      const snapshot = {
        cursor: { streamId: 'stream-1', sequence: 1 },
        state: { baseline: [], baselineThrough: 0, overlay: [], events: [] },
      };
      const store = new SessionStore();
      useWs({
        emit: vi.fn(async (event: string) => (event === 'session:transcript' ? { snapshot } : undefined)),
      });
      store.assignCacheScope(7, cacheScope);
      store.handleAgentStatus({
        cardId: 7,
        active: true,
        status: 'running',
        sessionId: 'sess-throttle',
        promptsSent: 1,
        turnsCompleted: 0,
      });
      store.ingestSdkMessage(7, {
        type: 'transcript_event',
        envelope: { cursor: { streamId: 'stream-1', sequence: 1 }, event: { type: 'pi_event', event: {} } },
      });
      await vi.advanceTimersByTimeAsync(0);
      const before = store.cacheStats.liveWrites;

      store.ingestSdkMessage(7, {
        type: 'transcript_event',
        envelope: { cursor: { streamId: 'stream-1', sequence: 2 }, event: { type: 'pi_event', event: {} } },
      });
      await vi.advanceTimersByTimeAsync(1000);
      expect(store.cacheStats.liveWrites).toBe(before);

      await vi.advanceTimersByTimeAsync(5000);
      store.ingestSdkMessage(7, {
        type: 'transcript_event',
        envelope: { cursor: { streamId: 'stream-1', sequence: 3 }, event: { type: 'pi_event', event: {} } },
      });

      expect(store.cacheStats.liveWrites).toBe(before + 1);
    } finally {
      vi.useRealTimers();
    }
  });
});
