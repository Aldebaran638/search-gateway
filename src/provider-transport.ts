// Use a dedicated dispatcher only for provider APIs, never the DNS-pinned HTML reader.
import { EnvHttpProxyAgent, fetch as undiciFetch } from 'undici';

export function providerTransport() {
  const dispatcher = new EnvHttpProxyAgent();
  const fetchImpl: typeof fetch = (input, init) =>
    undiciFetch(input as never, { ...init, dispatcher } as never) as unknown as Promise<Response>;
  return { fetchImpl, close: () => dispatcher.close() };
}
