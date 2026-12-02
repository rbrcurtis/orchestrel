import { describe, expect, it } from 'vitest';
import { appendTranscriptLive, historyBeforeLive, renderTranscriptHistory } from './transcript-display';
import { MessageAccumulator } from './message-accumulator';
import type { HistoryMessage } from './sdk-types';
import type { TranscriptState } from '../../src/shared/transcript-sync';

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

function liveState(entryIds: string[]): TranscriptState {
  return {
    baseline: entryIds.map((entryId, index) => ({
      entryId,
      entry: { id: entryId, type: 'message' },
      messages: [{ role: 'assistant', model: 'test-model', content: [{ type: 'text', text: `live ${index}` }] }],
    })),
    baselineThrough: 0,
    overlay: [],
    events: [],
  } as unknown as TranscriptState;
}

function userRows(accumulator: MessageAccumulator): string[] {
  return accumulator.conversation
    .filter((entry) => entry.kind === 'user')
    .map((entry) => (entry.kind === 'user' ? entry.content : ''));
}

describe('historyBeforeLive', () => {
  it('keeps only the records the live window does not render', () => {
    const history = [userHistory('a:0', 'one'), userHistory('b:0', 'two'), userHistory('c:0', 'three')];

    expect(historyBeforeLive(history, liveState(['b', 'c'])).map((message) => message.uuid)).toEqual(['a:0']);
    expect(historyBeforeLive(history, liveState(['x'])).map((message) => message.uuid)).toEqual(['a:0', 'b:0', 'c:0']);
    expect(historyBeforeLive(history, undefined)).toEqual(history);
    expect(historyBeforeLive(history, liveState([]))).toEqual(history);
  });
});

describe('renderTranscriptHistory with a live window', () => {
  it('appends the live window below the history instead of replacing it', () => {
    const accumulator = new MessageAccumulator();
    const history = [userHistory('a:0', 'one'), userHistory('b:0', 'two'), userHistory('c:0', 'three')];
    const live = liveState(['b', 'c']);

    renderTranscriptHistory(accumulator, historyBeforeLive(history, live));
    appendTranscriptLive(accumulator, live);

    expect(userRows(accumulator)).toEqual(['one']);
    expect(accumulator.conversation).toHaveLength(3);
  });

  it('does not duplicate the window a second paint appends', () => {
    const accumulator = new MessageAccumulator();
    const history = [userHistory('a:0', 'one'), userHistory('b:0', 'two')];
    const live = liveState(['b']);
    const rows = renderTranscriptHistory(accumulator, historyBeforeLive(history, live));

    appendTranscriptLive(accumulator, live);
    const first = accumulator.conversation.length;
    accumulator.trimTo(rows);
    appendTranscriptLive(accumulator, live);

    expect(first).toBe(2);
    expect(accumulator.conversation).toHaveLength(2);
    expect(userRows(accumulator)).toEqual(['one']);
  });
});
