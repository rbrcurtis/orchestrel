import type { ExtensionFactory } from '@earendil-works/pi-coding-agent';

export type ProviderHeaders = Record<string, Record<string, string>>;

export function createProviderHeadersExtension(headersByProvider: ProviderHeaders): ExtensionFactory {
  return (pi) => {
    if (Object.keys(headersByProvider).length === 0) return;
    pi.on('before_provider_headers', (event, ctx) => {
      const provider = ctx.model?.provider;
      if (!provider) return;
      const headers = headersByProvider[provider];
      if (!headers) return;
      Object.assign(event.headers, headers);
    });
  };
}
