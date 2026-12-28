import { randomBytes, randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, chmodSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const KNOWN_PROVIDERS = ['brave', 'exa', 'tavily'] as const;
export type KnownProvider = (typeof KNOWN_PROVIDERS)[number];

export interface GatewaySettings {
  cacheSearchTtlSeconds: number;
  cacheFetchTtlSeconds: number;
  logRetentionDays: number;
  timeoutMs: number;
  maxResults: number;
  maxMarkdownChars: number;
  fetchPageSize: number;
  cooldownAuthSeconds: number;
  cooldownRateSeconds: number;
  cooldownNetworkSeconds: number;
  quotaSyncSeconds: number;
  quotaExhaustedSeconds: number;
}

export interface ProviderOptions {
  base_url?: string;
  admin_base_url?: string;
  search_depth?: 'basic' | 'advanced';
}

export interface GatewayConfig {
  token: string;
  channels: Record<string, string[]>;
  channels_note?: string;
  off: string[];
  search_off: string[];
  fetch_off: string[];
  search_order: string[];
  fetch_order: string[];
  disabled_search: string[];
  disabled_fetch: string[];
  exa_service?: string;
  provider_options: Record<string, ProviderOptions>;
  settings: GatewaySettings;
}

export const DEFAULT_SETTINGS: GatewaySettings = {
  cacheSearchTtlSeconds: 300,
  cacheFetchTtlSeconds: 1800,
  logRetentionDays: 7,
  timeoutMs: 10000,
  maxResults: 5,
  maxMarkdownChars: 120000,
  fetchPageSize: 8000,
  cooldownAuthSeconds: 3600,
  cooldownRateSeconds: 60,
  cooldownNetworkSeconds: 60,
  quotaSyncSeconds: 60,
  quotaExhaustedSeconds: 3600,
};

export const SETTING_LIMITS: Record<keyof GatewaySettings, [number, number]> = {
  cacheSearchTtlSeconds: [0, 86400 * 30],
  cacheFetchTtlSeconds: [0, 86400 * 30],
  logRetentionDays: [1, 365],
  timeoutMs: [1000, 60000],
  maxResults: [1, 20],
  maxMarkdownChars: [1000, 500000],
  fetchPageSize: [200, 100000],
  cooldownAuthSeconds: [0, 86400 * 7],
  cooldownRateSeconds: [0, 86400],
  cooldownNetworkSeconds: [0, 86400],
  quotaSyncSeconds: [10, 3600],
  quotaExhaustedSeconds: [0, 86400 * 7],
};

export function configHome(override?: string): string {
  return override ?? process.env.SEARCH_GATEWAY_HOME ?? join(homedir(), '.config', 'search-gateway');
}

export function configPath(home: string): string {
  return join(home, 'config.json');
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

function uniqueStrings(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item === 'string' && item && !out.includes(item)) out.push(item);
  }
  return out;
}

function uniqueKeys(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item === 'string' && item && !out.includes(item)) out.push(item);
  }
  return out;
}

export function normalizeSettings(input: unknown): GatewaySettings {
  const raw = input && typeof input === 'object' ? (input as Record<string, unknown>) : {};
  const out = { ...DEFAULT_SETTINGS };
  for (const key of Object.keys(DEFAULT_SETTINGS) as (keyof GatewaySettings)[]) {
    const [min, max] = SETTING_LIMITS[key];
    out[key] = clampInt(raw[key], min, max, DEFAULT_SETTINGS[key]);
  }
  return out;
}

export function normalizeConfig(input: unknown, options?: { keepToken?: string }): GatewayConfig {
  const raw = input && typeof input === 'object' ? (input as Record<string, unknown>) : {};
  const token =
    typeof raw.token === 'string' && raw.token.length >= 16
      ? raw.token
      : (options?.keepToken ?? randomBytes(32).toString('base64url'));

  const rawChannels =
    raw.channels && typeof raw.channels === 'object' ? (raw.channels as Record<string, unknown>) : {};
  const channels: Record<string, string[]> = {};
  const channelOrder = [...KNOWN_PROVIDERS, ...Object.keys(rawChannels)];
  for (const name of channelOrder) {
    if (name in channels) continue;
    if (!(name in rawChannels) && !(KNOWN_PROVIDERS as readonly string[]).includes(name)) continue;
    channels[name] = uniqueKeys(rawChannels[name]);
  }

  const legacyOff = uniqueStrings(raw.off);
  const searchOff = uniqueStrings(raw.search_off);
  const fetchOff = uniqueStrings(raw.fetch_off);
  const disabledSearch = Array.isArray(raw.disabled_search)
    ? uniqueStrings(raw.disabled_search)
    : uniqueStrings([...legacyOff, ...searchOff]);
  const disabledFetch = Array.isArray(raw.disabled_fetch)
    ? uniqueStrings(raw.disabled_fetch)
    : uniqueStrings([...legacyOff, ...fetchOff]);

  const rawSearchOrder = uniqueStrings(raw.search_order);
  const searchOrderBase = rawSearchOrder.length ? rawSearchOrder : Object.keys(channels);
  const searchOrder = [...searchOrderBase, ...Object.keys(channels).filter((n) => !searchOrderBase.includes(n))];

  const rawFetchOrder = uniqueStrings(raw.fetch_order);
  const defaultFetchOrder = ['tavily', 'exa'].filter((n) => n in channels);
  const fetchOrderBase = rawFetchOrder.length ? rawFetchOrder : defaultFetchOrder;
  const fetchOrder = [...fetchOrderBase, ...defaultFetchOrder.filter((n) => !fetchOrderBase.includes(n))];

  const rawProviderOptions =
    raw.provider_options && typeof raw.provider_options === 'object'
      ? (raw.provider_options as Record<string, unknown>)
      : {};
  const provider_options: Record<string, ProviderOptions> = {};
  for (const [name, value] of Object.entries(rawProviderOptions)) {
    if (!value || typeof value !== 'object') continue;
    const v = value as Record<string, unknown>;
    const opts: ProviderOptions = {};
    if (typeof v.base_url === 'string' && v.base_url) opts.base_url = v.base_url.replace(/\/+$/, '');
    if (typeof v.admin_base_url === 'string' && v.admin_base_url) {
      opts.admin_base_url = v.admin_base_url.replace(/\/+$/, '');
    }
    if (v.search_depth === 'basic' || v.search_depth === 'advanced') opts.search_depth = v.search_depth;
    provider_options[name] = opts;
  }

  const exa_service =
    typeof raw.exa_service === 'string' && raw.exa_service ? raw.exa_service : undefined;

  return {
    token,
    channels,
    ...(typeof raw.channels_note === 'string' ? { channels_note: raw.channels_note } : {}),
    off: uniqueStrings(raw.off),
    search_off: uniqueStrings(raw.search_off),
    fetch_off: uniqueStrings(raw.fetch_off),
    search_order: searchOrder,
    fetch_order: fetchOrder,
    disabled_search: disabledSearch,
    disabled_fetch: disabledFetch,
    ...(exa_service ? { exa_service } : {}),
    provider_options,
    settings: normalizeSettings(raw.settings),
  };
}

export function syncLegacyFields(config: GatewayConfig): GatewayConfig {
  const bothDisabled = config.disabled_search.filter((n) => config.disabled_fetch.includes(n));
  return {
    ...config,
    off: bothDisabled,
    search_off: [...config.disabled_search],
    fetch_off: [...config.disabled_fetch],
  };
}

export function loadConfig(home: string): { config: GatewayConfig; existed: boolean } {
  const path = configPath(home);
  if (!existsSync(path)) {
    const config = normalizeConfig({});
    return { config, existed: false };
  }
  const raw = JSON.parse(readFileSync(path, 'utf8'));
  return { config: normalizeConfig(raw), existed: true };
}

export function saveConfigAtomic(home: string, config: GatewayConfig): void {
  const path = configPath(home);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const body = JSON.stringify(syncLegacyFields(config), null, 2) + '\n';
  const tmp = join(home, `.config.json.${randomUUID()}.tmp`);
  writeFileSync(tmp, body, { encoding: 'utf8', mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}

export interface BackupResult {
  directory: string;
  files: string[];
}

export function backupOnce(home: string): BackupResult {
  const marker = join(home, '.backup-created');
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const target = join(home, 'backups', `migration-${stamp}`);
  const files: string[] = [];
  const candidates = ['config.json', 'logs.sqlite', 'logs.sqlite-wal', 'logs.sqlite-shm'];
  if (existsSync(marker)) {
    try {
      const recorded = readFileSync(marker, 'utf8').trim();
      return { directory: recorded, files: [] };
    } catch {
      /* 标记损坏时重新确认 */
    }
  }
  mkdirSync(target, { recursive: true, mode: 0o700 });
  for (const name of candidates) {
    const source = join(home, name);
    if (!existsSync(source)) continue;
    const dest = join(target, name);
    copyFileSync(source, dest);
    chmodSync(dest, 0o600);
    files.push(dest);
  }
  writeFileSync(marker, target + '\n', { mode: 0o600 });
  return { directory: target, files };
}
