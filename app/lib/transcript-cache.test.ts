import 'fake-indexeddb/auto';
import { expect, it } from 'vitest';
import { readTranscriptPage, writeTranscriptPage } from './transcript-cache';

it('isolates accounts and rejects stale page writes without clearing newer records', async () => {
  const scope = { userId: 1, nodeName: 'local', sessionId: 'cache-stale' };
  const first = { anchor: 'latest', revision: 'r1', records: [{ id: 'one', text: 'hello' }] };
  expect(await writeTranscriptPage(scope, first, null)).toBe(true);
  expect(await readTranscriptPage(scope, 'latest')).toEqual(first);
  expect(await readTranscriptPage({ ...scope, userId: 2 }, 'latest')).toBeUndefined();
  const next = { ...first, revision: 'r2', records: [...first.records, { id: 'two', text: 'hello' }] };
  expect(await writeTranscriptPage(scope, next, 'r1')).toBe(true);
  expect(await writeTranscriptPage(scope, first, 'r1')).toBe(false);
  expect(await readTranscriptPage(scope, 'latest')).toEqual(next);
});

it('discards a cached live replica captured for another session', async () => {
  const scope = { userId: 1, nodeName: 'local', sessionId: 'cache-sess-a' };
  const other = { ...scope, sessionId: 'cache-sess-b' };
  const captured = { anchor: 'live', revision: 'stream-1:5', sessionId: 'cache-sess-a', records: [{ id: 'one' }] };
  expect(await writeTranscriptPage(scope, captured, null)).toBe(true);
  expect(await readTranscriptPage(scope, 'live')).toEqual(captured);
  expect(await writeTranscriptPage(other, captured, null)).toBe(true);

  expect(await readTranscriptPage(other, 'live')).toBeUndefined();
});

it('rejects a page larger than the cache budget', async () => {
  const scope = { userId: 1, nodeName: 'local', sessionId: 'cache-budget' };
  const oversized = {
    anchor: 'latest',
    revision: 'r1',
    records: [{ id: 'big', text: 'x'.repeat(11 * 1024 * 1024) }],
  };

  expect(await writeTranscriptPage(scope, oversized, null)).toBe(false);
  expect(await readTranscriptPage(scope, 'latest')).toBeUndefined();
});
