import { describe, expect, it } from 'vitest';
import { appendLiveWindow, renderTranscriptWindow } from './transcript-display';
import { MessageAccumulator } from './message-accumulator';
import type { HistoryMessage } from './sdk-types';
import type { TranscriptState } from '../../src/shared/transcript-sync';
import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import type { AgentMessage } from '@earendil-works/pi-agent-core';

const assistantMessage = (text: string): AgentMessage =>
  ({ role: 'assistant', model: 'test-model', content: [{ type: 'text', text }] }) as unknown as AgentMessage;

function userHistory(id: string, text: string, sequence?: number): HistoryMessage {
  return {
    type: 'user',
    uuid: id,
    sequence,
    session_id: 'sess-1',
    parent_tool_use_id: null,
    timestamp: 1,
    message: { role: 'user', content: text },
  };
}

function assistantHistory(id: string, text: string, sequence?: number): HistoryMessage {
  return {
    type: 'assistant',
    uuid: id,
    sequence,
    session_id: 'sess-1',
    parent_tool_use_id: null,
    timestamp: 2,
    message: { role: 'assistant', model: 'm', content: [{ type: 'text', text }] },
  } as HistoryMessage;
}

function thinkingAssistantHistory(id: string, thinking: string, text: string): HistoryMessage {
  return {
    type: 'assistant',
    uuid: id,
    sequence: 0,
    session_id: 'sess-1',
    parent_tool_use_id: null,
    timestamp: 2,
    message: {
      role: 'assistant',
      model: 'm',
      content: [
        { type: 'thinking', thinking },
        { type: 'text', text },
      ],
    },
  } as HistoryMessage;
}

function toolAssistantHistory(id: string, name: string, input: Record<string, unknown>): HistoryMessage {
  return {
    type: 'assistant',
    uuid: id,
    sequence: 0,
    session_id: 'sess-1',
    parent_tool_use_id: null,
    timestamp: 2,
    message: {
      role: 'assistant',
      model: 'm',
      content: [{ type: 'tool_use', id: 'call_1', name, input }],
    },
  } as HistoryMessage;
}

function streamingThinkingState(text: string): TranscriptState {
  return {
    baseline: [],
    baselineThrough: 0,
    events: [],
    overlay: [
      {
        lifecycleId: 'life-1',
        startSequence: 0,
        message: {
          role: 'assistant',
          model: 'test-model',
          content: [
            { type: 'thinking', thinking: 'plan' },
            { type: 'text', text },
          ],
        } as unknown as AgentMessage,
        toolInput: {},
      },
    ],
  };
}

function liveState(entryIds: string[]): TranscriptState {
  return {
    baseline: entryIds.map((entryId, index) => ({
      entryId,
      entry: { id: entryId, type: 'message' } as unknown as SessionEntry,
      messages: [assistantMessage(`live ${index}`)],
    })),
    baselineThrough: 0,
    overlay: [],
    events: [],
  };
}

function overlayState(lifecycleId: string): TranscriptState {
  return {
    baseline: [],
    baselineThrough: 0,
    overlay: [{ lifecycleId, startSequence: 0, message: assistantMessage('streaming'), toolInput: {} }],
    events: [],
  };
}

function userRows(accumulator: MessageAccumulator): string[] {
  return accumulator.conversation
    .filter((entry) => entry.kind === 'user')
    .map((entry) => (entry.kind === 'user' ? entry.content : ''));
}

function resultRows(accumulator: MessageAccumulator): number {
  return accumulator.conversation.filter((entry) => entry.kind === 'result').length;
}

describe('renderTranscriptWindow', () => {
  it('drops only the records the live window renders and keeps live order', () => {
    const accumulator = new MessageAccumulator();
    const history = [userHistory('a:0', 'one', 0), userHistory('b:0', 'two', 1), userHistory('c:0', 'three', 2)];

    renderTranscriptWindow(accumulator, history, liveState(['b', 'c']));

    expect(userRows(accumulator)).toEqual(['one']);
    expect(accumulator.conversation).toHaveLength(3);
  });

  it('keeps every confirmed record when the live window lags the page', () => {
    const accumulator = new MessageAccumulator();
    const history = [userHistory('a:0', 'one', 0), userHistory('b:0', 'two', 1), userHistory('c:0', 'three', 2)];

    renderTranscriptWindow(accumulator, history, liveState(['b']));

    expect(userRows(accumulator)).toEqual(['one', 'two', 'three']);
    expect(accumulator.conversation).toHaveLength(3);
  });

  it('leaves history untouched for an overlay-only live window', () => {
    const accumulator = new MessageAccumulator();

    renderTranscriptWindow(accumulator, [userHistory('a:0', 'one')], overlayState('life-1'));

    expect(userRows(accumulator)).toEqual(['one']);
    expect(accumulator.conversation).toHaveLength(2);
  });

  it('keeps both regions when the live window and the history do not overlap', () => {
    const accumulator = new MessageAccumulator();

    renderTranscriptWindow(accumulator, [userHistory('a:0', 'one')], liveState(['y', 'z']));

    expect(userRows(accumulator)).toEqual(['one']);
    expect(accumulator.conversation).toHaveLength(3);
  });

  it('keeps a newer live window whose baseline reaches back into an older page', () => {
    const accumulator = new MessageAccumulator();
    const history = [userHistory('old-1:0', 'old one', 0), userHistory('old-2:0', 'old two', 1)];

    renderTranscriptWindow(accumulator, history, liveState(['old-1', 'new-1']));

    expect(userRows(accumulator)).toEqual(['old two']);
    expect(accumulator.conversation).toHaveLength(3);
  });

  it('drops the live window when the page has records after its newest entry', () => {
    const accumulator = new MessageAccumulator();
    const history = [userHistory('a:0', 'one', 0), userHistory('b:0', 'two', 1)];

    renderTranscriptWindow(accumulator, history, liveState(['a']));

    expect(userRows(accumulator)).toEqual(['one', 'two']);
    expect(accumulator.conversation).toHaveLength(2);
  });

  it('renders every live record it covers when baseline and overlay exceed the window', () => {
    const accumulator = new MessageAccumulator();
    const entryIds = Array.from({ length: 100 }, (_, index) => `e${index}`);
    const state: TranscriptState = {
      ...liveState(entryIds),
      overlay: Array.from({ length: 40 }, (_, index) => ({
        lifecycleId: `o${index}`,
        startSequence: 0,
        message: assistantMessage(`overlay ${index}`),
        toolInput: {},
      })),
    };
    const history = entryIds.map((entryId, index) => assistantHistory(`${entryId}:0`, `baseline ${index}`, index));

    renderTranscriptWindow(accumulator, history, state);

    const texts = accumulator.conversation.flatMap((entry) =>
      entry.kind === 'blocks' ? entry.blocks.map((block) => block.content).filter((content) => content.length > 0) : [],
    );
    expect(texts).toHaveLength(140);
    expect(texts).toContain('baseline 0');
    expect(texts).toContain('overlay 39');
  });

  it('renders a persisted compaction only once when the live baseline also carries it', () => {
    const accumulator = new MessageAccumulator();
    const history: HistoryMessage[] = [
      {
        type: 'system',
        subtype: 'compact_boundary',
        source: 'orchestrel-bgc',
        uuid: 'c:1',
        sequence: 1,
        session_id: 'sess-1',
        parent_tool_use_id: null,
        timestamp: 1_700_000_000_000,
      },
    ];
    const live: TranscriptState = {
      baseline: [
        {
          entryId: 'c',
          entry: { id: 'c', type: 'compaction' } as unknown as SessionEntry,
          messages: [
            {
              role: 'compactionSummary',
              summary: 'summary',
              tokensBefore: 1,
              timestamp: 1_700_000_000_000,
            } as unknown as AgentMessage,
          ],
        },
      ],
      baselineThrough: 0,
      overlay: [],
      events: [],
    };

    renderTranscriptWindow(accumulator, history, live);

    expect(accumulator.conversation).toEqual([
      { kind: 'compact', label: 'Background compaction applied', timestamp: 1_700_000_000_000 },
    ]);
  });

  it('tolerates a history record with no uuid', () => {
    const accumulator = new MessageAccumulator();
    const legacy = { ...userHistory('x:0', 'legacy'), uuid: undefined } as unknown as HistoryMessage;

    expect(() =>
      renderTranscriptWindow(accumulator, [legacy, assistantHistory('a:0', 'live')], liveState(['a'])),
    ).not.toThrow();
    expect(userRows(accumulator)).toEqual(['legacy']);
  });

  it('does not duplicate the window a second paint appends', () => {
    const accumulator = new MessageAccumulator();
    const history = [userHistory('a:0', 'one', 0), userHistory('b:0', 'two', 1)];
    const live = liveState(['b']);
    const rows = renderTranscriptWindow(accumulator, history, live);
    const first = accumulator.conversation.length;

    accumulator.trimTo(rows);
    appendLiveWindow(accumulator, live);

    expect(first).toBe(2);
    expect(accumulator.conversation).toHaveLength(2);
    expect(userRows(accumulator)).toEqual(['one']);
  });

  it('keeps an open thinking block across a full repaint', () => {
    const accumulator = new MessageAccumulator();
    renderTranscriptWindow(accumulator, [thinkingAssistantHistory('a:0', 'first thought', 'reply')], undefined);
    const blocks = accumulator.conversation.find((entry) => entry.kind === 'blocks');
    const thinking = blocks?.kind === 'blocks' ? blocks.blocks.find((block) => block.type === 'thinking') : undefined;
    if (!thinking) throw new Error('expected thinking block');
    thinking.isOpen = true;

    renderTranscriptWindow(accumulator, [thinkingAssistantHistory('a:0', 'updated thought', 'reply')], undefined);

    const repaintedEntry = accumulator.conversation.find((entry) => entry.kind === 'blocks');
    const repainted =
      repaintedEntry?.kind === 'blocks'
        ? repaintedEntry.blocks.find((block) => block.type === 'thinking')
        : undefined;
    expect(repainted).toBe(thinking);
    expect(repainted?.content).toBe('updated thought');
    expect(repainted?.isOpen).toBe(true);
  });

  it('keeps an open thinking block when streaming text arrives', () => {
    const accumulator = new MessageAccumulator();
    renderTranscriptWindow(accumulator, [], streamingThinkingState('first'));
    const blocks = accumulator.conversation.find((entry) => entry.kind === 'blocks');
    const thinking = blocks?.kind === 'blocks' ? blocks.blocks.find((block) => block.type === 'thinking') : undefined;
    if (!thinking) throw new Error('expected thinking block');
    thinking.isOpen = true;

    accumulator.trimTo(0);
    appendLiveWindow(accumulator, streamingThinkingState('first and more'));

    const repaintedEntry = accumulator.conversation.find((entry) => entry.kind === 'blocks');
    const repainted =
      repaintedEntry?.kind === 'blocks'
        ? repaintedEntry.blocks.find((block) => block.type === 'thinking')
        : undefined;
    expect(repainted).toBe(thinking);
    expect(repainted?.isOpen).toBe(true);
  });

  it('keeps an open tool block across a full repaint', () => {
    const accumulator = new MessageAccumulator();
    renderTranscriptWindow(accumulator, [toolAssistantHistory('a:0', 'Read', { file_path: '/repo/a.ts' })], undefined);
    const blocks = accumulator.conversation.find((entry) => entry.kind === 'blocks');
    const tool = blocks?.kind === 'blocks' ? blocks.blocks.find((block) => block.type === 'tool_use') : undefined;
    if (!tool) throw new Error('expected tool block');
    tool.isOpen = true;

    renderTranscriptWindow(accumulator, [toolAssistantHistory('a:0', 'Read', { file_path: '/repo/b.ts' })], undefined);

    const repaintedEntry = accumulator.conversation.find((entry) => entry.kind === 'blocks');
    const repainted =
      repaintedEntry?.kind === 'blocks'
        ? repaintedEntry.blocks.find((block) => block.type === 'tool_use')
        : undefined;
    expect(repainted).toBe(tool);
    expect(repainted?.input).toBe(JSON.stringify({ file_path: '/repo/b.ts' }));
    expect(repainted?.isOpen).toBe(true);
  });

  it('flushes the open turn only when the overlay drains', () => {
    const accumulator = new MessageAccumulator();
    renderTranscriptWindow(accumulator, [userHistory('a:0', 'one')], undefined);
    accumulator.handleHistoryMessage(assistantHistory('a:1', 'reply'));

    appendLiveWindow(accumulator, overlayState('life-1'));
    const streaming = resultRows(accumulator);

    appendLiveWindow(accumulator, { ...overlayState('life-1'), overlay: [] });
    const settled = resultRows(accumulator);

    expect({ streaming, settled }).toEqual({ streaming: 0, settled: 1 });
  });
});
