import { describe, expect, it } from 'vitest';
import { deriveSessionError } from './derive-session-error';
import type { ConversationEntry } from './message-accumulator';

const user = (content: string): ConversationEntry => ({ kind: 'user', content, timestamp: 1 });
const error = (message: string): ConversationEntry => ({ kind: 'error', message, timestamp: 2 });
const result = (subtype: string, errorMessage?: string): ConversationEntry => ({
  kind: 'result',
  data: { subtype, errorMessage } as never,
  timestamp: 3,
});

describe('deriveSessionError', () => {
  it('reports the error of the turn that failed', () => {
    expect(deriveSessionError([user('go'), error('boom')], 'errored')).toBe('boom');
  });

  it('clears once a later prompt is in the feed', () => {
    expect(deriveSessionError([user('go'), error('boom'), user('retry')], 'errored')).toBeNull();
  });

  it('reports a failed result even when the session exits completed', () => {
    expect(deriveSessionError([user('go'), result('error_during_execution', 'kaboom')], 'completed')).toBe('kaboom');
  });

  it('clears a failed result once a later turn succeeds', () => {
    const conversation = [user('go'), result('error_during_execution', 'kaboom'), user('retry'), result('success')];
    expect(deriveSessionError(conversation, 'completed')).toBeNull();
  });

  it('ignores max-turns results', () => {
    expect(deriveSessionError([user('go'), result('error_max_turns')], 'completed')).toBeNull();
  });
});
