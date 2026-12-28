import type { GatewayConfig, ProviderOptions } from './config.ts';

export interface ProviderDefinition {
  name: string;
  label: string;
  /** search2ai Core SDK provider 名称；必须存在于 SDK provider 注册表中 */
  sdkName: string;
  capabilities: { search: boolean; fetch: boolean };
  defaultBaseUrl?: string;
  defaultAdminBaseUrl?: string;
  authHeader: string;
  authScheme?: 'bearer';
  quotaSync: 'tavily' | 'exa-team' | 'headers' | 'none';
  sdkOptions(apiKey: string, config: GatewayConfig): Record<string, unknown>;
}

function baseUrlFor(provider: string, config: GatewayConfig, fallback: string | undefined): string | undefined {
  const configured = config.provider_options?.[provider]?.base_url;
  return (configured ?? fallback)?.replace(/\/+$/, '');
}

export function providerBaseUrl(name: string, config: GatewayConfig): string | undefined {
  const def = providerDefinition(name);
  if (!def) return undefined;
  return baseUrlFor(name, config, def.defaultBaseUrl);
}

export function providerAdminBaseUrl(name: string, config: GatewayConfig): string | undefined {
  const def = providerDefinition(name);
  if (!def) return undefined;
  const opts: ProviderOptions | undefined = config.provider_options?.[name];
  return (opts?.admin_base_url ?? opts?.base_url ?? def.defaultAdminBaseUrl ?? def.defaultBaseUrl)?.replace(/\/+$/, '');
}

export function applyProviderAuth(
  headers: Headers,
  definition: ProviderDefinition,
  apiKey: string,
): void {
  if (definition.authScheme === 'bearer') {
    headers.set(definition.authHeader, `Bearer ${apiKey}`);
  } else {
    headers.set(definition.authHeader, apiKey);
  }
}

const registry = new Map<string, ProviderDefinition>();

export function registerProviderDefinition(definition: ProviderDefinition): void {
  registry.set(definition.name, definition);
}

export function providerDefinition(name: string): ProviderDefinition | undefined {
  return registry.get(name);
}

export function listProviderDefinitions(): ProviderDefinition[] {
  return [...registry.values()];
}

let defaultsRegistered = false;
export function registerDefaultProviders(): void {
  if (defaultsRegistered) return;
  defaultsRegistered = true;

  registerProviderDefinition({
    name: 'brave',
    label: 'Brave',
    sdkName: 'brave',
    capabilities: { search: true, fetch: false },
    defaultBaseUrl: 'https://api.search.brave.com/res/v1',
    authHeader: 'X-Subscription-Token',
    quotaSync: 'headers',
    sdkOptions: (apiKey, config) => ({
      apiKey,
      baseUrl: providerBaseUrl('brave', config),
    }),
  });

  registerProviderDefinition({
    name: 'exa',
    label: 'Exa',
    sdkName: 'exa',
    capabilities: { search: true, fetch: true },
    defaultBaseUrl: 'https://api.exa.ai',
    defaultAdminBaseUrl: 'https://admin-api.exa.ai',
    authHeader: 'x-api-key',
    quotaSync: 'exa-team',
    sdkOptions: (apiKey, config) => ({
      apiKey,
      baseUrl: providerBaseUrl('exa', config),
    }),
  });

  registerProviderDefinition({
    name: 'tavily',
    label: 'Tavily',
    sdkName: 'tavily',
    capabilities: { search: true, fetch: true },
    defaultBaseUrl: 'https://api.tavily.com',
    authHeader: 'Authorization',
    authScheme: 'bearer',
    quotaSync: 'tavily',
    sdkOptions: (apiKey, config) => {
      const opts: Record<string, unknown> = {
        apiKey,
        baseUrl: providerBaseUrl('tavily', config),
      };
      const depth = config.provider_options?.tavily?.search_depth;
      if (depth) opts.searchDepth = depth;
      return opts;
    },
  });
}

export function matchProviderByUrl(
  url: string,
  config: GatewayConfig,
): ProviderDefinition | undefined {
  let best: { def: ProviderDefinition; length: number } | undefined;
  for (const def of registry.values()) {
    if (!def.defaultBaseUrl) continue;
    const base = providerBaseUrl(def.name, config);
    if (!base) continue;
    if (url === base || url.startsWith(`${base}/`) || url.startsWith(`${base}?`)) {
      if (!best || base.length > best.length) best = { def, length: base.length };
    }
  }
  return best?.def;
}

export function providerMatchesBase(url: string, base: string): boolean {
  const normalized = base.replace(/\/+$/, '');
  return url === normalized || url.startsWith(`${normalized}/`);
}
