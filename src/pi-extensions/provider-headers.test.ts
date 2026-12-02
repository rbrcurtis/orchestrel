import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { describe, expect, it } from 'vitest';
import { createProviderHeadersExtension, type ProviderHeaders } from './provider-headers';

type HeadersHandler = (event: { headers: Record<string, string> }, ctx: unknown) => void;

function load(headersByProvider: ProviderHeaders): HeadersHandler | undefined {
  let handler: HeadersHandler | undefined;
  const pi = {
    on: (event: string, fn: HeadersHandler) => {
      if (event === 'before_provider_headers') handler = fn;
    },
  } as unknown as ExtensionAPI;
  createProviderHeadersExtension(headersByProvider)({ ...pi, on: pi.on } as never);
  return handler;
}

const ctxFor = (provider: string | undefined) => ({ model: provider ? { provider } : undefined });

describe('createProviderHeadersExtension', () => {
  it('adds the configured headers for the active provider', () => {
    const handler = load({ opencode: { 'x-opencode-session': 'fixed-session' } });
    const event = { headers: { authorization: 'Bearer k' } };
    handler!(event, ctxFor('opencode'));
    expect(event.headers).toEqual({ authorization: 'Bearer k', 'x-opencode-session': 'fixed-session' });
  });

  it('leaves other providers and modelless contexts untouched', () => {
    const handler = load({ opencode: { 'x-opencode-session': 'fixed-session' } });
    const other = { headers: {} };
    handler!(other, ctxFor('deepseek'));
    handler!(other, ctxFor(undefined));
    expect(other.headers).toEqual({});
  });

  it('registers nothing when no provider declares headers', () => {
    expect(load({})).toBeUndefined();
  });
});
