// The chat endpoint has no access to the general provider chain. Basic fallback is an explicit operator opt-in.
import { createTavily } from 'search2ai/core';
import type { GatewayConfig } from './config.ts';
import { parseRetryAfterSeconds, type KeyManager } from './keys.ts';

const denied = { status: 503, body: { code: 'free_budget', retryable: false } };

export class FreeSearch {
  private busy = false;
  private readonly cached = new Map<string, { until: number; body: Record<string, unknown> }>();
  private readonly transport: typeof fetch;
  private readonly keys: KeyManager;

  constructor(transport: typeof fetch, keys: KeyManager) {
    this.transport = transport;
    this.keys = keys;
  }

  async run(input: unknown, config: GatewayConfig, signal: AbortSignal) {
    if (typeof input !== 'string' || !input.trim() || input.length > 1000) {
      return { status: 400, body: { code: 'invalid_query', retryable: false } };
    }
    if (
      process.env.ALDERA_TAVILY_FREE_BASIC !== '1' ||
      config.disabled_search.includes('tavily') ||
      !config.search_order.includes('tavily') ||
      config.provider_options.tavily?.base_url ||
      config.provider_options.tavily?.admin_base_url
    )
      return denied;
    const query = input.trim();
    const hit = this.cached.get(query);
    if (hit && hit.until > Date.now()) return { status: 200, body: hit.body };
    const candidate = this.keys.candidates('tavily', config)[0];
    if (!candidate || this.busy) return denied;
    this.busy = true;
    const timeout = AbortSignal.any([signal, AbortSignal.timeout(14000)]);
    let limited: { status: number; body: Record<string, unknown> } | undefined;
    const request: typeof fetch = async (url, init) => {
      const response = await this.transport(url, { ...init, redirect: 'error', signal: timeout });
      if (response.status === 429) {
        const retryAfterSeconds = parseRetryAfterSeconds(response.headers.get('retry-after'));
        limited = { status: 429, body: { code: 'rate_limited', retryable: true, retryAfterSeconds } };
      }
      return response;
    };
    try {
      const usage = await request('https://api.tavily.com/usage', {
        headers: { authorization: `Bearer ${candidate.key}` },
      });
      if (!usage.ok) return limited ?? denied;
      const { account } = await usage.json();
      if (
        account?.current_plan !== 'Researcher' ||
        account.plan_limit !== 1000 ||
        account.paygo_usage !== 0 ||
        !Number.isSafeInteger(account.plan_usage) ||
        account.plan_usage < 0 ||
        account.plan_usage >= 900
      )
        return denied;
      const provider = createTavily({ apiKey: candidate.key, searchDepth: 'basic' });
      if (!provider.search) return denied;
      this.keys.markUsed('tavily', candidate.keyId);
      const results = await provider.search({ query, maxResults: 5 }, { signal: timeout, fetch: request });
      const body = { results };
      if (results.length && config.settings.cacheSearchTtlSeconds > 0) {
        if (this.cached.size >= 100) this.cached.delete(this.cached.keys().next().value!);
        this.cached.set(query, { until: Date.now() + config.settings.cacheSearchTtlSeconds * 1000, body });
      }
      return { status: 200, body };
    } catch {
      return limited ?? denied;
    } finally {
      this.busy = false;
    }
  }
}
