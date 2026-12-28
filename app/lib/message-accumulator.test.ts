import { describe, expect, it } from 'vitest';
import { MessageAccumulator } from './message-accumulator';
import { INJECTED_COMMANDS_MARKER } from '../../src/shared/slash-commands';
import type { SdkMessage } from './sdk-types';

describe('MessageAccumulator compaction markers', () => {
  it('surfaces BGC start messages as compact markers', () => {
    const acc = new MessageAccumulator();
    const timestamp = Date.UTC(2026, 3, 27, 12, 0, 0);

    acc.handleMessage({
      type: 'system',
      subtype: 'bgc_started',
      timestamp,
    } as SdkMessage);

    expect(acc.conversation).toEqual([{ kind: 'compact', label: 'Background compaction started', timestamp }]);
  });

  it('surfaces a failed BGC as its own terminal marker with the reason', () => {
    const acc = new MessageAccumulator();
    const timestamp = Date.UTC(2026, 3, 27, 12, 2, 0);

    acc.handleMessage({
      type: 'system',
      subtype: 'bgc_failed',
      message: 'generation hit the token cap',
      timestamp,
    } as SdkMessage);

    expect(acc.conversation).toEqual([
      { kind: 'compact', label: 'Background compaction failed: generation hit the token cap', timestamp },
    ]);
  });

  it('surfaces BGC applied messages as compact markers', () => {
    const acc = new MessageAccumulator();
    const timestamp = Date.UTC(2026, 3, 27, 12, 1, 0);

    acc.handleMessage({
      type: 'system',
      subtype: 'compact_boundary',
      source: 'orchestrel-bgc',
      timestamp,
    } as SdkMessage);

    expect(acc.conversation).toEqual([{ kind: 'compact', label: 'Background compaction applied', timestamp }]);
  });
});

describe('MessageAccumulator subagent feed', () => {
  it('shows the final Pi subagent result when task notification completes', () => {
    const acc = new MessageAccumulator();

    acc.handleMessage({
      type: 'task_started',
      task_id: 'call_agent',
      description: 'Review implementation',
    } as SdkMessage);
    acc.handleMessage({
      type: 'task_notification',
      task_id: 'call_agent',
      status: 'failed',
      result: 'Provider rejected request',
    } as SdkMessage);

    expect(acc.subagents.get('call_agent')).toEqual({
      taskId: 'call_agent',
      description: 'Review implementation',
      status: 'failed',
      lastProgress: 'Provider rejected request',
    });
  });
});

describe('MessageAccumulator history display', () => {
  it('collapses expanded skill XML embedded among prose and other command syntax', () => {
    const acc = new MessageAccumulator();

    acc.handleHistoryMessage({
      type: 'user',
      uuid: 'msg_skill',
      session_id: 'sess_1',
      parent_tool_use_id: null,
      message: {
        role: 'user',
        content:
          'Check /foo(bar), then <skill name="push" location="/skills/push/SKILL.md">\nFull instructions\n</skill>',
      },
    });

    expect(acc.conversation).toEqual([
      expect.objectContaining({ kind: 'user', content: 'Check /foo(bar), then /push' }),
    ]);
  });

  it('stamps a history turn divider with the assistant reply, not the next prompt', () => {
    const acc = new MessageAccumulator();
    const turnEndedAt = Date.UTC(2026, 3, 27, 12, 5, 0);
    const followUpSentAt = Date.UTC(2026, 3, 27, 13, 45, 0);

    acc.handleHistoryMessage({
      type: 'user',
      uuid: 'msg_1',
      session_id: 'sess_1',
      timestamp: Date.UTC(2026, 3, 27, 12, 0, 0),
      parent_tool_use_id: null,
      message: { role: 'user', content: 'first prompt' },
    });
    acc.handleHistoryMessage({
      type: 'assistant',
      uuid: 'msg_2',
      session_id: 'sess_1',
      timestamp: turnEndedAt,
      parent_tool_use_id: null,
      message: { role: 'assistant', content: [{ type: 'text', text: 'done' }], model: 'sonnet' },
    });
    acc.handleHistoryMessage({
      type: 'user',
      uuid: 'msg_3',
      session_id: 'sess_1',
      timestamp: followUpSentAt,
      parent_tool_use_id: null,
      message: { role: 'user', content: 'follow-up prompt' },
    });

    const result = acc.conversation.find((e) => e.kind === 'result');
    expect(result).toMatchObject({ kind: 'result', timestamp: turnEndedAt });
  });

  it('strips appended injected commands from cached history', () => {
    const acc = new MessageAccumulator();

    acc.handleHistoryMessage({
      type: 'user',
      uuid: 'msg_injected',
      session_id: 'sess_1',
      parent_tool_use_id: null,
      message: {
        role: 'user',
        content: `then /pr(dev) please${INJECTED_COMMANDS_MARKER}Target \`dev\`.`,
      },
    });

    expect(acc.conversation).toEqual([expect.objectContaining({ kind: 'user', content: 'then /pr(dev) please' })]);
  });
});

describe('MessageAccumulator app line placement', () => {
  it('inserts a marker where its timestamp belongs instead of at the bottom', () => {
    const acc = new MessageAccumulator();
    acc.conversation.push({ kind: 'user', content: 'first', timestamp: 1_000_000 });
    acc.conversation.push({ kind: 'user', content: 'second', timestamp: 3_000_000 });

    acc.appendEntries([{ kind: 'compact', label: 'Background compaction started', timestamp: 2_000_000 }]);

    expect(acc.conversation.map((entry) => entry.timestamp)).toEqual([1_000_000, 2_000_000, 3_000_000]);
  });

  it('appends a marker that is newer than the feed', () => {
    const acc = new MessageAccumulator();
    acc.conversation.push({ kind: 'user', content: 'first', timestamp: 1_000_000 });

    acc.appendEntries([{ kind: 'compact', label: 'Context compacted', timestamp: 2_000_000 }]);

    expect(acc.conversation).toHaveLength(2);
    expect(acc.conversation[1]).toMatchObject({ kind: 'compact', label: 'Context compacted' });
  });

  it('skips a marker the feed already carries', () => {
    const acc = new MessageAccumulator();
    const marker = { kind: 'compact', label: 'Context compacted', timestamp: 2_000_000 } as const;
    acc.conversation.push({ kind: 'user', content: 'first', timestamp: 1_000_000 }, marker);

    acc.appendEntries([{ ...marker }]);
    acc.appendEntries([{ ...marker }]);

    expect(acc.conversation).toHaveLength(2);
  });

  it('skips a live compaction marker that differs only slightly from history', () => {
    const acc = new MessageAccumulator();
    const label = 'Background compaction applied';
    acc.conversation.push({ kind: 'compact', label, timestamp: 1_000_000 });

    acc.appendEntries([{ kind: 'compact', label, timestamp: 1_004_000 }]);
    acc.appendEntries([{ kind: 'compact', label, timestamp: 1_020_000 }]);

    expect(acc.conversation.map((entry) => entry.timestamp)).toEqual([1_000_000, 1_020_000]);
  });
});
