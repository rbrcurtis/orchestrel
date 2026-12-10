import type { TranscriptState } from '../../src/shared/transcript-sync';
import { sliceLiveWindow } from './live-window';
import { MessageAccumulator } from './message-accumulator';
import type { HistoryMessage } from './sdk-types';

function liveWindowIsBehind(history: HistoryMessage[], live: TranscriptState | undefined): boolean {
  if (!live || live.baseline.length === 0 || history.length === 0) return false;
  const newestHistorySequence = history[history.length - 1].sequence;
  if (newestHistorySequence == null) return false;
  const newestLiveEntry = live.baseline[live.baseline.length - 1].entryId;
  const liveSequence = history.find((message) => message.uuid.split(':')[0] === newestLiveEntry)?.sequence;
  if (liveSequence == null) return false;
  return liveSequence < newestHistorySequence;
}

export function appendLiveWindow(accumulator: MessageAccumulator, state: TranscriptState): void {
  const records = sliceLiveWindow(state);
  for (const { id, message } of records) {
    const base = {
      uuid: id,
      session_id: '',
      parent_tool_use_id: null,
      timestamp: 'timestamp' in message ? message.timestamp : undefined,
    };
    if (message.role === 'user') {
      accumulator.handleHistoryMessage({
        ...base,
        type: 'user',
        message: { role: 'user', content: message.content },
      } as HistoryMessage);
    } else if (message.role === 'assistant') {
      accumulator.handleHistoryMessage({
        ...base,
        type: 'assistant',
        message: {
          role: 'assistant',
          model: message.model,
          content: message.content.map((block) =>
            block.type === 'toolCall'
              ? { type: 'tool_use', id: block.id, name: block.name, input: block.arguments }
              : block,
          ),
        },
      } as HistoryMessage);
    } else if (message.role === 'toolResult') {
      accumulator.handleHistoryMessage({
        ...base,
        type: 'user',
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: message.toolCallId,
              content: message.content,
              is_error: message.isError,
            },
          ],
        },
      } as HistoryMessage);
    } else if (message.role === 'compactionSummary') {
      accumulator.handleHistoryMessage({ ...base, type: 'system', subtype: 'compact_boundary' } as HistoryMessage);
    }
  }
  if (state.overlay.length === 0) accumulator.flushHistory();
}

/** Replace the transcript with the composed history and live window. Returns the history row count. */
export function renderTranscriptWindow(
  accumulator: MessageAccumulator,
  history: HistoryMessage[],
  live: TranscriptState | undefined,
): number {
  const liveWindow = live && !liveWindowIsBehind(history, live) ? live : undefined;
  const covered = new Set(liveWindow ? sliceLiveWindow(liveWindow).map((record) => record.id) : []);
  accumulator.clear();
  for (const message of history) {
    if (!covered.has(message.uuid)) accumulator.handleHistoryMessage(message);
  }
  accumulator.flushHistory();
  const rows = accumulator.conversation.length;
  if (liveWindow) appendLiveWindow(accumulator, liveWindow);
  return rows;
}
