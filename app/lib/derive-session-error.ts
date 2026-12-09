import type { ConversationEntry } from './message-accumulator';
import type { SessionState } from '../stores/session-store';

export function deriveSessionError(
  conversation: ConversationEntry[],
  status: SessionState['status'],
): string | null {
  const lastUserIndex = conversation.findLastIndex((entry) => entry.kind === 'user');
  if (status === 'errored') {
    for (let index = conversation.length - 1; index > lastUserIndex; index -= 1) {
      const entry = conversation[index];
      if (entry.kind === 'error') return entry.message;
    }
    return null;
  }
  const resultIndex = conversation.findLastIndex((entry) => entry.kind === 'result');
  if (resultIndex <= lastUserIndex) return null;
  const result = conversation[resultIndex];
  if (result.kind !== 'result') return null;
  if (result.data.subtype === 'success' || result.data.subtype === 'error_max_turns') return null;
  return result.data.errorMessage?.trim() || 'Turn failed';
}
