import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux';
import { deletePiSessionFiles, getPiSessionHistoryPage, rewindPiSessionLastUser } from './pi-session-history';
import type { TranscriptHistoryRecord } from '../shared/transcript-history';
import { TRANSCRIPT_PAGE_SIZE } from '../shared/transcript-history';

it('pages stable entry identities and rejects a changed prefix', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'history-page-'));
  try {
    const manager = SessionManager.create(dir);
    for (let i = 0; i < 135; i++) {
      manager.appendMessage({ role: 'user', content: 'identical prompt', timestamp: 1 });
      manager.appendMessage(fauxAssistantMessage(`answer-${i}`));
    }
    const id = manager.getSessionId();
    const latest = await getPiSessionHistoryPage(id, dir, {});
    expect(latest.records).toHaveLength(TRANSCRIPT_PAGE_SIZE);
    expect(new Set(latest.records.map((r) => r.id)).size).toBe(TRANSCRIPT_PAGE_SIZE);
    expect(latest.hasOlder).toBe(true);
    const older = await getPiSessionHistoryPage(id, dir, { before: latest.before!, revision: latest.revision });
    expect(older.records).toHaveLength(TRANSCRIPT_PAGE_SIZE);
    expect(older.hasNewer).toBe(true);
    expect(latest.records.some((r) => older.records.some((o) => o.id === r.id))).toBe(false);
    const unchanged = await getPiSessionHistoryPage(id, dir, { after: latest.after!, prefix: latest.prefix });
    expect(unchanged.records).toEqual([]);
    expect(unchanged.reset).toBe(false);
    manager.appendMessage({ role: 'user', content: 'new', timestamp: 1 });
    const delta = await getPiSessionHistoryPage(id, dir, { after: latest.after!, prefix: latest.prefix });
    expect(delta.records).toHaveLength(1);
    expect(delta.reset).toBe(false);
    const stale = await getPiSessionHistoryPage(id, dir, { after: latest.after!, prefix: 'bad' });
    expect(stale.reset).toBe(true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// A compacted session must page its FULL history: everything the compaction
// summarized stays browsable above the compact marker, not just the kept tail.
it('pages pre-compaction entries from the full branch', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'history-compact-'));
  try {
    const manager = SessionManager.create(dir);
    manager.appendMessage({ role: 'user', content: 'archived-0', timestamp: 0 });
    manager.appendMessage(fauxAssistantMessage('archived-answer-0'));
    for (let i = 1; i < 50; i++) {
      manager.appendMessage({ role: 'user', content: `archived-${i}`, timestamp: i });
      manager.appendMessage(fauxAssistantMessage(`archived-answer-${i}`));
    }
    const keep = manager.appendMessage({ role: 'user', content: 'kept', timestamp: 100 });
    manager.appendCompaction('summary of archived work', keep, 1000);
    for (let i = 0; i < 50; i++) {
      manager.appendMessage({ role: 'user', content: `after-${i}`, timestamp: 200 + i });
      manager.appendMessage(fauxAssistantMessage(`after-answer-${i}`));
    }
    const id = manager.getSessionId();

    const all: TranscriptHistoryRecord[] = [];
    let page = await getPiSessionHistoryPage(id, dir, {});
    expect(page.reset).toBe(false);
    while (true) {
      all.push(...page.records);
      if (!page.hasOlder || !page.before) break;
      page = await getPiSessionHistoryPage(id, dir, { before: page.before, revision: page.revision });
      expect(page.reset).toBe(false);
    }

    const joined = all.map((r) => JSON.stringify(r.message)).join('|');
    // Every pre-compaction message is served — not just the kept tail.
    for (let i = 0; i < 50; i++) {
      expect(joined).toContain(`archived-${i}`);
      expect(joined).toContain(`archived-answer-${i}`);
    }
    // The compaction renders as its marker; the tail after it is intact.
    expect(joined).toContain('compact_boundary');
    expect(joined).toContain('after-answer-49');
    // Far more than the kept tail (kept + marker + 100 tail = 102) — we walked
    // the full branch, not buildContextEntries().
    expect(all.length).toBeGreaterThan(150);
    expect(page.hasOlder).toBe(false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// A window at the tail of a long session still has to know where the session began:
// record 0 (the synthetic init record) is not in it.
it('reports the session start alongside any window of records', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'history-start-'));
  try {
    const manager = SessionManager.create(dir);
    manager.appendModelChange('deepseek', 'deepseek-flash');
    for (let i = 0; i < 135; i++) {
      manager.appendMessage({ role: 'user', content: `prompt-${i}`, timestamp: i });
      manager.appendMessage(fauxAssistantMessage(`answer-${i}`));
    }
    const id = manager.getSessionId();
    const latest = await getPiSessionHistoryPage(id, dir, {});
    expect(latest.hasOlder).toBe(true);
    expect(latest.records.some((r) => r.id === `${id}:init`)).toBe(false);
    expect(latest.sessionStart?.model).toBe('deepseek-flash');
    expect(latest.sessionStart?.timestamp).toEqual(expect.any(Number));

    let page = latest;
    while (page.hasOlder && page.before) {
      page = await getPiSessionHistoryPage(id, dir, { before: page.before, revision: page.revision });
    }
    expect(page.records[0].id).toBe(`${id}:init`);
    expect((page.records[0].message as { uuid?: string }).uuid).toBe(`${id}:init`);
    expect((page.records[0].message as { timestamp?: number }).timestamp).toBe(latest.sessionStart?.timestamp);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// Card 989: an April card whose session file was cleaned up. The reader used to throw,
// the backend turned that into an error, and the client fell back to session:load on
// every reconnect — forever, for a transcript that no longer exists.
it('answers an empty page when the session file is gone', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'history-gone-'));
  try {
    const page = await getPiSessionHistoryPage('00000000-0000-4000-8000-000000000000', dir, {});
    expect(page.records).toEqual([]);
    expect(page.hasOlder).toBe(false);
    expect(page.hasNewer).toBe(false);
    expect(page.reset).toBe(false);
    expect(page.sessionId).toBe('00000000-0000-4000-8000-000000000000');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('deletes every JSONL file for a session id and clears its history', async () => {
  const root = await mkdtemp(join(tmpdir(), 'history-delete-'));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(root, 'agent');
  try {
    const cwd = join(root, 'repo');
    await mkdir(cwd);
    const manager = SessionManager.create(cwd, undefined, { id: 'delete-me-session' });
    manager.appendMessage({ role: 'user', content: 'hello', timestamp: 1 });
    const file = manager.getSessionFile();
    if (!file) throw new Error('expected session file');
    expect(existsSync(file)).toBe(true);
    expect((await getPiSessionHistoryPage('delete-me-session', cwd, {})).records.length).toBeGreaterThan(0);

    expect(await deletePiSessionFiles('delete-me-session', cwd)).toEqual([file]);

    expect(existsSync(file)).toBe(false);
    expect((await getPiSessionHistoryPage('delete-me-session', cwd, {})).records).toEqual([]);
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    await rm(root, { recursive: true, force: true });
  }
});

it('rewinds the last user turn and clears all turns for an initial prompt', async () => {
  const root = await mkdtemp(join(tmpdir(), 'history-rewind-'));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(root, 'agent');
  try {
    const cwd = join(root, 'repo');
    await mkdir(cwd);
    const manager = SessionManager.create(cwd, undefined, { id: 'rewind-session' });
    manager.appendModelChange('deepseek', 'deepseek-flash');
    manager.appendMessage({ role: 'user', content: 'first prompt', timestamp: 1 });
    manager.appendMessage(fauxAssistantMessage('first answer'));
    manager.appendCustomEntry('orc.author', { userId: 1, email: 'ryan@example.com', kind: 'human' });
    const targetId = manager.appendMessage({ role: 'user', content: 'bad prompt', timestamp: 3 });
    manager.appendMessage(fauxAssistantMessage('discarded answer'));

    expect(await rewindPiSessionLastUser('rewind-session', cwd, { entryId: targetId })).toBe(true);
    const rewound = await getPiSessionHistoryPage('rewind-session', cwd, {});
    const rewoundText = JSON.stringify(rewound.records);
    expect(rewoundText).toContain('first prompt');
    expect(rewoundText).toContain('first answer');
    expect(rewoundText).not.toContain('bad prompt');
    expect(rewoundText).not.toContain('discarded answer');
    const file = manager.getSessionFile();
    if (!file) throw new Error('expected session file');
    expect(readFileSync(file, 'utf8')).not.toContain('orc.author');

    await rewindPiSessionLastUser('rewind-session', cwd, { initial: true });
    const cleared = await getPiSessionHistoryPage('rewind-session', cwd, {});
    const clearedText = JSON.stringify(cleared.records);
    expect(clearedText).not.toContain('first prompt');
    expect(clearedText).not.toContain('first answer');
    expect(cleared.sessionStart?.model).toBe('deepseek-flash');
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    await rm(root, { recursive: true, force: true });
  }
});
