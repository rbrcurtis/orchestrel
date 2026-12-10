import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { TranscriptState } from '../../src/shared/transcript-sync';

const LIVE_WINDOW_RECORD_LIMIT = 120;

export interface LiveWindowRecord {
  id: string;
  message: AgentMessage;
}

export function sliceLiveWindow(state: TranscriptState | undefined): LiveWindowRecord[] {
  if (!state) return [];
  const records = [
    ...state.baseline.flatMap((entry) =>
      entry.messages.map((message, part) => ({ id: `${entry.entryId}:${part}`, message })),
    ),
    ...state.overlay.map((entry) => ({ id: entry.lifecycleId, message: entry.message })),
  ];
  return records.slice(-LIVE_WINDOW_RECORD_LIMIT);
}

export function collectLiveRecordIds(state: TranscriptState | undefined): Set<string> {
  return new Set(sliceLiveWindow(state).map((record) => record.id));
}
