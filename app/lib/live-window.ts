import type { TranscriptState } from '../../src/shared/transcript-sync';

export function collectLiveRecordIds(state: TranscriptState | undefined): Set<string> {
  const ids = new Set<string>();
  if (!state) return ids;
  for (const entry of state.baseline) {
    for (let part = 0; part < entry.messages.length; part++) ids.add(`${entry.entryId}:${part}`);
  }
  for (const entry of state.overlay) ids.add(entry.lifecycleId);
  return ids;
}
