import type { TranscriptState } from '../../src/shared/transcript-sync';
import { collectLiveRecordIds } from './live-window';
import { MessageAccumulator } from './message-accumulator';
import type { HistoryMessage } from './sdk-types';

const LIVE_WINDOW_RECORD_LIMIT = 120;

function readEntryId(recordId: string | undefined): string {
  if (!recordId) return '';
  const separator = recordId.indexOf(':');
  return separator < 0 ? recordId : recordId.slice(0, separator);
}

function isLiveWindowBehind(history: HistoryMessage[], live: TranscriptState | undefined): boolean {
  if (!live || live.baseline.length === 0 || history.length === 0) return false;
  const covered = new Set(live.baseline.map((entry) => entry.entryId));
  if (!history.some((message) => covered.has(readEntryId(message.uuid)))) return false;
  return !covered.has(readEntryId(history[history.length - 1].uuid));
}

interface TranscriptComposition {
  history: HistoryMessage[];
  live: TranscriptState | undefined;
}

function composeTranscript(history: HistoryMessage[], live: TranscriptState | undefined): TranscriptComposition {
  if (!live || live.baseline.length === 0) return { history, live };
  if (isLiveWindowBehind(history, live)) return { history, live: undefined };
  const covered = collectLiveRecordIds(live);
  return { history: history.filter((message) => !covered.has(message.uuid)), live };
}

function renderHistoryWindow(accumulator: MessageAccumulator, history: HistoryMessage[]): number {
  accumulator.clear();
  for (const message of history) accumulator.handleHistoryMessage(message);
  accumulator.flushHistory();
  return accumulator.conversation.length;
}

export function appendLiveWindow(accumulator: MessageAccumulator, state: TranscriptState): void {
  const records = [
    ...state.baseline.flatMap((entry) =>
      entry.messages.map((message, part) => ({ id: `${entry.entryId}:${part}`, message })),
    ),
    ...state.overlay.map((entry) => ({ id: entry.lifecycleId, message: entry.message })),
  ].slice(-LIVE_WINDOW_RECORD_LIMIT);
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
  const composition = composeTranscript(history, live);
  const rows = renderHistoryWindow(accumulator, composition.history);
  if (composition.live) appendLiveWindow(accumulator, composition.live);
  return rows;
}
