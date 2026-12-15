import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { pruneSessionHistory } from '../pruneSessionHistory';

describe('pruneSessionHistory', () => {
  const dirs: string[] = [];

  afterEach(() => {
    vi.useRealTimers();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function makeManager() {
    const dir = mkdtempSync(join(tmpdir(), 'orchestrel-prune-'));
    dirs.push(dir);
    return { dir, manager: SessionManager.create(dir, dir) };
  }

  it('drops entries older than 60 days at the latest compaction boundary and keeps the tail intact', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const { manager } = makeManager();
    const oldUser = manager.appendMessage({ role: 'user', content: 'ancient', timestamp: Date.now() });
    const oldReply = manager.appendMessage({ role: 'user', content: 'ancient reply', timestamp: Date.now() });

    vi.setSystemTime(new Date('2026-03-14T00:00:00Z'));
    const keptUser = manager.appendMessage({ role: 'user', content: 'recent', timestamp: Date.now() });
    const compactionId = manager.appendCompaction('SUMMARY', keptUser, 100, undefined, true);
    const postCompaction = manager.appendMessage({ role: 'user', content: 'after', timestamp: Date.now() });

    vi.setSystemTime(new Date('2026-03-15T00:00:00Z'));
    expect(pruneSessionHistory(manager)).toBe(true);

    const onDisk = readFileSync(manager.getSessionFile()!, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { type: string; id: string; parentId?: string | null; summary?: string });
    expect(onDisk.map((entry) => entry.type)).toEqual(['session', 'message', 'compaction', 'message']);
    expect(onDisk[1].id).toBe(keptUser);
    expect(onDisk[1].parentId).toBeNull();
    expect(onDisk[2].id).toBe(compactionId);
    expect(onDisk[2].parentId).toBe(keptUser);
    expect(onDisk[2].summary).toBe('SUMMARY');
    expect(onDisk[3].id).toBe(postCompaction);
    expect(onDisk[3].parentId).toBe(compactionId);
    expect(manager.getBranch().map((entry) => entry.id)).not.toContain(oldUser);
    expect(manager.getBranch().map((entry) => entry.id)).not.toContain(oldReply);

    const next = manager.appendMessage({ role: 'user', content: 'next', timestamp: Date.now() });
    expect(manager.getEntry(next)?.parentId).toBe(postCompaction);
    expect(readFileSync(manager.getSessionFile()!, 'utf8')).toContain(`"id":"${next}"`);
  });

  it('keeps the file unchanged when every summarized entry is younger than 60 days', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-14T00:00:00Z'));
    const { manager } = makeManager();
    const first = manager.appendMessage({ role: 'user', content: 'old', timestamp: Date.now() });
    const kept = manager.appendMessage({ role: 'user', content: 'kept', timestamp: Date.now() });
    manager.appendCompaction('SUMMARY', kept, 100, undefined, true);
    const before = readFileSync(manager.getSessionFile()!, 'utf8');

    vi.setSystemTime(new Date('2026-03-15T00:00:00Z'));
    expect(pruneSessionHistory(manager)).toBe(false);
    expect(readFileSync(manager.getSessionFile()!, 'utf8')).toBe(before);
    expect(manager.getBranch().map((entry) => entry.id)).toContain(first);
  });

  it('does nothing when there is no compaction boundary to cut at', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const { manager } = makeManager();
    const old = manager.appendMessage({ role: 'user', content: 'old', timestamp: Date.now() });
    const before = readFileSync(manager.getSessionFile()!, 'utf8');

    vi.setSystemTime(new Date('2026-03-15T00:00:00Z'));
    expect(pruneSessionHistory(manager)).toBe(false);
    expect(readFileSync(manager.getSessionFile()!, 'utf8')).toBe(before);
    expect(manager.getBranch().map((entry) => entry.id)).toContain(old);
  });
});
