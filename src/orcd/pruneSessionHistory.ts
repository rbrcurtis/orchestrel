import { renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import type { SessionEntry, SessionManager } from '@earendil-works/pi-coding-agent';

const SESSION_RETENTION_MS = 60 * 24 * 60 * 60 * 1000;

export function pruneSessionHistory(sessionManager: SessionManager): void {
  const file = sessionManager.getSessionFile();
  const header = sessionManager.getHeader();
  const branch = sessionManager.getBranch();
  let compactionIndex = branch.length - 1;
  while (compactionIndex >= 0 && branch[compactionIndex].type !== 'compaction') compactionIndex--;
  const compaction = branch[compactionIndex] as (SessionEntry & { firstKeptEntryId?: string }) | undefined;
  const boundary = compaction ? branch.findIndex((entry) => entry.id === compaction.firstKeptEntryId) : -1;
  if (file && header && compaction && boundary > 0 && compactionIndex >= boundary) {
    const cutoff = Date.now() - SESSION_RETENTION_MS;
    const expired = branch.slice(0, boundary).some((entry) => {
      const timestamp = typeof entry.timestamp === 'string' ? Date.parse(entry.timestamp) : NaN;
      return Number.isFinite(timestamp) && timestamp < cutoff;
    });
    if (expired) {
      const retained = branch.slice(boundary);
      const retainedIds = new Set(retained.map((entry) => entry.id));
      const entries = retained.map((entry) =>
        entry.parentId && !retainedIds.has(entry.parentId) ? { ...entry, parentId: null } : entry,
      );
      const content = `${[header, ...entries].map((entry) => JSON.stringify(entry)).join('\n')}\n`;
      const temp = `${file}.${process.pid}.prune`;
      rmSync(temp, { force: true });
      writeFileSync(temp, content, { mode: statSync(file).mode & 0o777 });
      renameSync(temp, file);
      sessionManager.setSessionFile(file);
    }
  }
}
