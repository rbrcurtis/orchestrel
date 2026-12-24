import { describe, expect, it } from 'vitest';
import { TranscriptReplica } from '../../src/shared/transcript-reducer';
import type { TranscriptHistoryPage, TranscriptHistoryRecord } from '../../src/shared/transcript-history';
import type { TranscriptEvent, TranscriptState } from '../../src/shared/transcript-sync';
import { TranscriptProjection } from './transcript-projection';
import type { HistoryMessage } from './sdk-types';

function makeRandom(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    return state / 2_147_483_648;
  };
}

function userRecord(sequence: number): TranscriptHistoryRecord {
  const id = `entry-${sequence}:0`;
  return {
    id,
    sequence,
    message: {
      type: 'user',
      uuid: id,
      sequence,
      session_id: 'sess-1',
      parent_tool_use_id: null,
      timestamp: 1_000 + sequence,
      message: { role: 'user', content: `prompt ${sequence}` },
    } satisfies HistoryMessage,
  };
}

function page(records: TranscriptHistoryRecord[], hasOlder = false, hasNewer = false): TranscriptHistoryPage {
  return {
    sessionId: 'sess-1',
    revision: 'rev-1',
    records,
    before: records[0]?.id ?? null,
    after: records.at(-1)?.id ?? null,
    prefix: 'p',
    hasOlder,
    hasNewer,
    reset: false,
  };
}

function snapshotState(sequences: number[]): { cursor: { streamId: string; sequence: number }; state: TranscriptState } {
  const baseline = sequences.map((sequence) => ({
    entryId: `entry-${sequence}`,
    entry: { id: `entry-${sequence}`, type: 'message' },
    messages: [{ role: 'user', content: `prompt ${sequence}`, timestamp: 1_000 + sequence }],
  }));
  return {
    cursor: { streamId: 'stream-1', sequence: sequences.length },
    state: { baseline, baselineThrough: 0, overlay: [], events: [] } as unknown as TranscriptState,
  };
}

function userRows(projection: TranscriptProjection): string[] {
  return projection.conversation
    .filter((entry) => entry.kind === 'user')
    .map((entry) => (entry.kind === 'user' ? entry.content : ''));
}

describe('TranscriptProjection interleavings', () => {
  it('renders the same rows however the page and the live window arrive', () => {
    for (let seed = 1; seed <= 40; seed += 1) {
      const random = makeRandom(seed);
      const projection = new TranscriptProjection();
      const records = [userRecord(0), userRecord(1), userRecord(2)];

      for (let step = 0; step < 12; step += 1) {
        const action = Math.floor(random() * 4);
        if (action === 0) projection.applyPage(page(records));
        if (action === 1) {
          const replica = new TranscriptReplica();
          const { cursor, state } = snapshotState([2, 3]);
          replica.applySnapshot(cursor, state);
          projection.setReplica(replica);
        }
        if (action === 2) projection.appendAppLine({ kind: 'compact', label: 'Context compacted', timestamp: 2_000 });
        if (action === 3) projection.render();

        projection.render();
        const rendered = projection.conversation.length;
        projection.render();
        expect(projection.conversation.length).toBe(rendered);
        expect(userRows(projection)).toEqual([...new Set(userRows(projection))]);
        const markers = projection.conversation.filter((entry) => entry.kind === 'compact').length;
        expect(markers).toBeLessThanOrEqual(1);
      }
    }
  });

  it('keeps every history prompt exactly once across a page reload and a live repaint', () => {
    const projection = new TranscriptProjection();
    const records = [userRecord(0), userRecord(1), userRecord(2)];
    projection.applyPage(page(records));

    const replica = new TranscriptReplica();
    const { cursor, state } = snapshotState([1, 2, 3]);
    replica.applySnapshot(cursor, state);
    projection.setReplica(replica);

    projection.render();
    projection.repaintLive();
    projection.render();

    expect(userRows(projection)).toEqual(['prompt 0', 'prompt 1', 'prompt 2', 'prompt 3']);
  });

  it('reports the window change of the page it applied last', () => {
    const projection = new TranscriptProjection();
    const older = page([userRecord(0), userRecord(1)], true, false);
    const newer = page([userRecord(0), userRecord(1), userRecord(2)], true, false);

    projection.applyPage(older);
    expect(projection.windowChange).toBe('replace');
    expect(projection.hasOlderHistory).toBe(true);

    projection.applyPage(newer);
    expect(projection.windowChange).toBe('tail');

    projection.applyPage(page([userRecord(3), userRecord(4)]));
    expect(projection.windowChange).toBe('head');
  });

  it('drops a replica the page has outrun and keeps the page rows', () => {
    const projection = new TranscriptProjection();
    const replica = new TranscriptReplica();
    const { cursor, state } = snapshotState([0, 1]);
    replica.applySnapshot(cursor, state);
    projection.setReplica(replica);

    const cursorBeforeDrop = projection.detachReplica();
    projection.applyPage(page([userRecord(0), userRecord(1), userRecord(2)]));

    expect(cursorBeforeDrop).toEqual({ streamId: 'stream-1', sequence: 2 });
    expect(projection.replica).toBeUndefined();
    expect(userRows(projection)).toEqual(['prompt 0', 'prompt 1', 'prompt 2']);
  });

  it('replays a live window below the history it does not cover', () => {
    const projection = new TranscriptProjection();
    projection.applyPage(page([userRecord(0), userRecord(1)]));
    const replica = new TranscriptReplica();
    const { cursor, state } = snapshotState([1, 2]);
    replica.applySnapshot(cursor, state);
    projection.setReplica(replica);
    projection.render();

    expect(userRows(projection)).toEqual(['prompt 0', 'prompt 1', 'prompt 2']);
    expect(projection.diag().loaded).toBe(true);
  });
});

describe('TranscriptProjection rewind', () => {
  it('removes the edited user entry and everything after it from history and live state', () => {
    const projection = new TranscriptProjection();
    projection.applyPage(page([userRecord(0), userRecord(1), userRecord(2)]));
    const replica = new TranscriptReplica();
    const { cursor, state } = snapshotState([1, 2, 3]);
    replica.applySnapshot(cursor, state);
    projection.setReplica(replica);
    projection.render();
    expect(userRows(projection)).toEqual(['prompt 0', 'prompt 1', 'prompt 2', 'prompt 3']);

    projection.rewindLocal('entry-1', false);

    expect(userRows(projection)).toEqual(['prompt 0']);
  });

  it('clears every visible message for an initial prompt rewind', () => {
    const projection = new TranscriptProjection();
    projection.applyPage(page([userRecord(0), userRecord(1)]));
    const replica = new TranscriptReplica();
    const { cursor, state } = snapshotState([0, 1]);
    replica.applySnapshot(cursor, state);
    projection.setReplica(replica);
    projection.render();

    projection.rewindLocal(undefined, true);

    expect(userRows(projection)).toEqual([]);
  });
});

describe('TranscriptProjection replay ordering', () => {
  it('refuses an envelope that skips a sequence', () => {
    const replica = new TranscriptReplica();
    const { cursor, state } = snapshotState([0]);
    replica.applySnapshot(cursor, state);

    const result = replica.accept({
      cursor: { streamId: 'stream-1', sequence: 3 },
      event: { type: 'pi_event', event: {} } as TranscriptEvent,
    });

    expect(result.type).toBe('snapshot_required');
  });
});
