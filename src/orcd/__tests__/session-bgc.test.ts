import { describe, expect, it } from 'vitest';
import { OrcdSession } from '../session';
import type { OrcdMessage } from '../../shared/orcd-protocol';

function syntheticSubtypes(s: OrcdSession): string[] {
  const seen: string[] = [];
  s.subscribe((m: OrcdMessage) => {
    if (m.type === 'stream_event') {
      const e = m.event as { type?: string; subtype?: string };
      if (e.type === 'system' && e.subtype) seen.push(e.subtype);
    }
  });
  return seen;
}

describe('OrcdSession BGC event mapping', () => {
  it('maps Pi compaction_start/end to bgc_started/compact_boundary', () => {
    const s = new OrcdSession({ cwd: '/tmp', model: 'm', provider: 'test', sessionId: 'idmap' });
    const seen = syntheticSubtypes(s);
    s['emitMappedPiEvent']({ type: 'compaction_start', reason: 'threshold' });
    s['emitMappedPiEvent']({ type: 'compaction_end', reason: 'threshold', result: { summary: 'x' } });
    expect(seen).toEqual(['bgc_started', 'compact_boundary']);
  });

  it('maps a manual /compact to its own compact_started/compact_done lifecycle, not BGC', () => {
    const s = new OrcdSession({ cwd: '/tmp', model: 'm', provider: 'test', sessionId: 'manual' });
    const seen = syntheticSubtypes(s);
    s['emitMappedPiEvent']({ type: 'compaction_start', reason: 'manual' });
    s['emitMappedPiEvent']({ type: 'compaction_end', reason: 'manual', result: { summary: 'x' } });
    expect(seen).toEqual(['compact_started', 'compact_done']);
  });

  it('isIdle reflects the running flag', () => {
    const s = new OrcdSession({ cwd: '/tmp', model: 'm', provider: 'test', sessionId: 'idle' });
    expect(s.isIdle()).toBe(true);
  });

  it('holds an overflow error back until recovery fails, then emits it once', () => {
    const s = new OrcdSession({ cwd: '/tmp', model: 'm', provider: 'test', sessionId: 'overflow' });
    const errors: string[] = [];
    s.subscribe((m) => {
      if (m.type === 'error') errors.push(m.error);
    });
    s['suppressedOverflowError'] = '400 {"error":{"message":"This model\'s maximum context length is 240000 tokens"}}';

    expect(errors).toEqual([]);
    s.emitSuppressedOverflowError();
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('maximum context length');
    s.emitSuppressedOverflowError();
    expect(errors).toHaveLength(1);
  });

  it('context_usage window prefers node config over a stale BE-passed value', () => {
    const s = new OrcdSession({
      cwd: '/tmp',
      model: 'fable',
      provider: 'anthropic',
      sessionId: 'window',
      contextWindow: 200000,
      providerConfig: {
        type: 'anthropic',
        label: 'Anthropic',
        baseUrl: '',
        apiKey: '',
        models: { fable: { label: 'Fable 5', modelID: 'claude-fable-5', contextWindow: 1000000 } },
      },
    });
    let win = 0;
    s.subscribe((m) => {
      if (m.type === 'context_usage') win = m.contextWindow;
    });
    s['emitMappedPiEvent']({ type: 'turn_end', message: { role: 'assistant', usage: { totalTokens: 186825 } } });
    expect(win).toBe(1000000);
  });

  it('does not swallow non-compaction events', () => {
    const s = new OrcdSession({ cwd: '/tmp', model: 'm', provider: 'test', sessionId: 'passthru' });
    const events: unknown[] = [];
    s.subscribe((m) => {
      if (m.type === 'stream_event') events.push(m.event);
    });
    s['emitMappedPiEvent']({
      type: 'message_update',
      assistantMessageEvent: { type: 'text_delta', delta: 'hi', contentIndex: 0 },
    });
    expect(events.length).toBeGreaterThan(0);
    const subtypes = events
      .filter((e): e is { subtype?: string } => typeof e === 'object' && e !== null)
      .map((e) => e.subtype);
    expect(subtypes).not.toContain('bgc_started');
    expect(subtypes).not.toContain('compact_boundary');
  });
});

describe('OrcdSession rewind', () => {
  it('stops a running turn without run-end compaction and resets context accounting', async () => {
    const s = new OrcdSession({ cwd: '/tmp', model: 'm', provider: 'test', sessionId: 'rewind' });
    let hookRan = false;
    let rewoundWith: unknown;
    s.onBeforeExit(async () => {
      hookRan = true;
    });
    s.lastContextTokens = 150000;
    s['running'] = true;
    s['piSession'] = {
      abort: async () => {
        await s['finalizeExit'](s['runEpoch']);
      },
      rewindLastUser: (target: unknown) => {
        rewoundWith = target;
        return true;
      },
    } as never;

    await s.rewindLastUser({ entryId: 'entry-2' });

    expect(hookRan).toBe(false);
    expect(rewoundWith).toEqual({ entryId: 'entry-2' });
    expect(s.lastContextTokens).toBe(0);
    expect(s.state).toBe('stopped');
  });
});

describe('OrcdSession context accounting', () => {
  function usageEvent(tokens: number) {
    return {
      type: 'turn_end',
      message: { role: 'assistant', usage: { totalTokens: tokens, contextWindow: 500000 } },
    };
  }

  function contextReports(s: OrcdSession): number[] {
    const reports: number[] = [];
    s.subscribe((m) => {
      if (m.type === 'context_usage') reports.push(m.contextTokens);
    });
    return reports;
  }

  it('reports the largest context seen since the last compaction', () => {
    const s = new OrcdSession({ cwd: '/tmp', model: 'm', provider: 'test', sessionId: 'watermark' });
    const reports = contextReports(s);

    s['emitMappedPiEvent'](usageEvent(150000));
    s['emitMappedPiEvent'](usageEvent(142000));

    expect(reports).toEqual([150000, 150000]);
  });

  it('starts over from the first report after a compaction splices the transcript', () => {
    const s = new OrcdSession({ cwd: '/tmp', model: 'm', provider: 'test', sessionId: 'splice' });
    const reports = contextReports(s);

    s['emitMappedPiEvent'](usageEvent(200000));
    s['emitMappedPiEvent']({ type: 'compaction_end', reason: 'threshold', result: { summary: 'x' } });
    s['emitMappedPiEvent'](usageEvent(40000));

    expect(reports).toEqual([200000, 40000]);
    expect(s.lastContextTokens).toBe(40000);
  });

  it('starts over after a manual /compact finishes', () => {
    const s = new OrcdSession({ cwd: '/tmp', model: 'm', provider: 'test', sessionId: 'manual-reset' });

    s['emitMappedPiEvent'](usageEvent(200000));
    s.emitCompactStarted();
    s.emitCompactDone();

    expect(s.lastContextTokens).toBe(0);
  });

  it('discards usage from a turn_end that splices context in a turn-end hook', () => {
    const s = new OrcdSession({ cwd: '/tmp', model: 'm', provider: 'test', sessionId: 'splice-hook' });
    const reports = contextReports(s);
    let remainingSplices = 1;
    s.onTurnEnd(() => {
      if (remainingSplices === 0) return;
      remainingSplices -= 1;
      s.emitCompactBoundary();
    });

    s['emitMappedPiEvent'](usageEvent(222336));
    expect(reports).toEqual([]);
    expect(s.lastContextTokens).toBe(0);

    s['emitMappedPiEvent'](usageEvent(40000));
    expect(reports).toEqual([40000]);
    expect(s.lastContextTokens).toBe(40000);
  });
});

describe('OrcdSession window exhaustion', () => {
  function exhaustedSession(id: string, tokens: number, window: number): OrcdSession {
    const s = new OrcdSession({ cwd: '/tmp', model: 'm', provider: 'test', sessionId: id });
    s.lastContextTokens = tokens;
    s.lastContextWindow = window;
    return s;
  }

  async function endRunWithStopReason(s: OrcdSession, stopReason: string): Promise<void> {
    s['emitMappedPiEvent']({
      type: 'turn_end',
      message: { role: 'assistant', stopReason },
      toolResults: [],
    });
    await s['finalizeExit'](s['runEpoch']);
  }

  it('treats a length stop at the window edge as an overflow that needs compaction', async () => {
    const s = exhaustedSession('exhaust-length', 238_000, 240_000);
    await endRunWithStopReason(s, 'length');
    expect(s.endedOnWindowExhaustion()).toBe(true);
    expect(s.needsOverflowCompaction()).toBe(true);
  });

  it('does not treat a length stop with room left as an overflow', async () => {
    const s = exhaustedSession('exhaust-budget', 96_000, 240_000);
    await endRunWithStopReason(s, 'length');
    expect(s.endedOnWindowExhaustion()).toBe(false);
    expect(s.needsOverflowCompaction()).toBe(false);
  });

  it('latches window exhaustion when a turn-end splice clears the context size', async () => {
    const s = exhaustedSession('exhaust-splice', 238_000, 240_000);
    s.onTurnEnd(() => s.emitCompactBoundary());
    await endRunWithStopReason(s, 'length');
    expect(s.lastContextTokens).toBe(0);
    expect(s.endedOnWindowExhaustion()).toBe(true);
    expect(s.needsOverflowCompaction()).toBe(true);
  });

  it('does not treat a clean stop at the window edge as an overflow', async () => {
    const s = exhaustedSession('exhaust-clean', 238_000, 240_000);
    await endRunWithStopReason(s, 'stop');
    expect(s.endedOnWindowExhaustion()).toBe(false);
    expect(s.needsOverflowCompaction()).toBe(false);
  });

  it('runs turn-end hooks at every turn boundary', () => {
    const s = new OrcdSession({ cwd: '/tmp', model: 'm', provider: 'test', sessionId: 'turnhook' });
    const seen: string[] = [];
    s.onTurnEnd(() => seen.push('turn'));
    s['emitMappedPiEvent']({ type: 'turn_start' });
    s['emitMappedPiEvent']({
      type: 'turn_end',
      message: { role: 'assistant', stopReason: 'stop' },
      toolResults: [],
    });
    expect(seen).toEqual(['turn']);
  });
});
