import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  configHome,
  configPath,
  DEFAULT_SETTINGS,
  loadConfig,
  normalizeConfig,
  saveConfigAtomic,
  SETTING_LIMITS,
  type GatewayConfig,
  type GatewaySettings,
} from './config.ts';
import { GatewayDb, type AttemptUsageRow, type LogRow } from './db.ts';
import { FreeSearch } from './free-search.ts';
import { GatewayEngine, type FetchOptions, type ExecMeta, type ExecResult, type HtmlFetch } from './engine.ts';
import { KeyManager, keyFingerprint } from './keys.ts';
import {
  listProviderDefinitions,
  providerDefinition,
  registerDefaultProviders,
} from './providers.ts';
import { QuotaSyncer } from './quota.ts';
import type { DnsLookup } from './security.ts';

export interface ReadingSettings {
  enabled: boolean;
  model: string;
  auto: boolean;
  threshold: number;
}

const DEFAULT_READING: ReadingSettings = { enabled: false, model: '', auto: false, threshold: 12000 };

function normalizeReading(input: unknown): ReadingSettings {
  const raw = input && typeof input === 'object' ? input as Record<string, unknown> : {};
  const enabled = raw.enabled === true;
  const model = typeof raw.model === 'string' && raw.model.length <= 512 && (!enabled || /^[^\s/]+\/\S+$/.test(raw.model)) ? raw.model : '';
  const threshold = typeof raw.threshold === 'number' && Number.isInteger(raw.threshold) ? Math.min(120000, Math.max(1000, raw.threshold)) : DEFAULT_READING.threshold;
  return { enabled: enabled && Boolean(model), model, auto: raw.auto === true, threshold };
}
export class ApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export interface GatewayServiceOptions {
  home?: string;
  fetchImpl?: typeof fetch;
  htmlFetch?: HtmlFetch;
  lookup?: DnsLookup;
  now?: () => number;
  autoSync?: boolean;
}

interface QuotaItemView {
  provider: string;
  scope: string;
  keyId: string | null;
  metric: string;
  balance: number | null;
  limit: number | null;
  used: number | null;
  label: string;
  shared: boolean;
  sharedBy?: number;
  details: Record<string, unknown> | null;
  checkedAt: number;
}

interface LocalUsageSummary {
  calls: number;
  successes: number;
  avgMs: number | null;
}

function startOfLocalDay(now: number): number {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function startOfLocalMonth(now: number): number {
  const d = new Date(now);
  d.setDate(1);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function parseDetails(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function aggregateUsage(rows: AttemptUsageRow[]): LocalUsageSummary {
  let calls = 0;
  let successes = 0;
  let weighted = 0;
  let weight = 0;
  for (const row of rows) {
    calls += row.calls;
    successes += row.successes;
    if (row.avg_ms !== null && row.calls > 0) {
      weighted += row.avg_ms * row.calls;
      weight += row.calls;
    }
  }
  return { calls, successes, avgMs: weight > 0 ? weighted / weight : null };
}

export class GatewayService {
  readonly home: string;
  readonly db: GatewayDb;
  readonly configPath: string;
  private config: GatewayConfig;
  private readonly now: () => number;
  private readonly keys: KeyManager;
  private readonly quota: QuotaSyncer;
  private readonly engine: GatewayEngine;
  private readonly free: FreeSearch;
  private readonly autoSync: boolean;
  private syncTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;

  constructor(options: GatewayServiceOptions = {}) {
    registerDefaultProviders();
    this.home = configHome(options.home);
    this.now = options.now ?? Date.now;
    this.autoSync = options.autoSync !== false;
    const loaded = loadConfig(this.home);
    if (!loaded.existed) {
      saveConfigAtomic(this.home, loaded.config);
    }
    this.config = loaded.config;
    this.configPath = configPath(this.home);
    this.db = new GatewayDb(this.home);
    this.keys = new KeyManager(this.db, this.now);
    this.keys.syncConfig(this.config);
    this.quota = new QuotaSyncer(this.db, () => this.config, this.keys, options.fetchImpl, this.now);
    this.free = new FreeSearch(options.fetchImpl ?? fetch, this.keys);
    this.engine = new GatewayEngine({
      db: this.db,
      getConfig: () => this.config,
      keys: this.keys,
      quota: this.quota,
      fetchImpl: options.fetchImpl,
      htmlFetch: options.htmlFetch,
      lookup: options.lookup,
      now: this.now,
    });
  }

  startSyncLoop(): void {
    if (!this.autoSync || this.stopped) return;
    const run = async (): Promise<void> => {
      if (this.stopped) return;
      try {
        await this.quota.refresh();
      } catch {
        /* 同步错误已写入状态表 */
      }
      if (this.stopped) return;
      const interval = Math.max(10, this.config.settings.quotaSyncSeconds) * 1000;
      this.syncTimer = setTimeout(() => void run(), interval);
      this.syncTimer.unref?.();
    };
    this.syncTimer = setTimeout(() => void run(), 0);
    this.syncTimer.unref?.();
  }

  stop(): void {
    this.stopped = true;
    if (this.syncTimer) clearTimeout(this.syncTimer);
    this.syncTimer = null;
    this.quota.stop();
    this.db.close();
  }

  getConfig(): GatewayConfig {
    return this.config;
  }

  readingSettings(): ReadingSettings {
    try { return normalizeReading(JSON.parse(readFileSync(join(this.home, 'reading-settings.json'), 'utf8'))); } catch { return DEFAULT_READING; }
  }

  saveReadingSettings(input: unknown): ReadingSettings {
    const settings = normalizeReading(input);
    mkdirSync(this.home, { recursive: true, mode: 0o700 });
    const file = join(this.home, 'reading-settings.json');
    writeFileSync(`${file}.tmp`, JSON.stringify(settings), { mode: 0o600 });
    renameSync(`${file}.tmp`, file);
    return settings;
  }



  private commitConfig(next: GatewayConfig): GatewayConfig {
    const normalized = normalizeConfig(next, { keepToken: next.token });
    saveConfigAtomic(this.home, normalized);
    this.config = normalized;
    this.keys.syncConfig(normalized);
    this.engine.rebuild();
    return normalized;
  }

  private cloneConfig(): GatewayConfig {
    return structuredClone(this.config);
  }

  private providerNames(): string[] {
    const names: string[] = [];
    for (const name of Object.keys(this.config.channels)) {
      if (providerDefinition(name) && !names.includes(name)) names.push(name);
    }
    return names;
  }

  executeSearch(query: unknown): Promise<ExecResult> {
    return this.engine.executeSearch(query);
  }

  freeSearch(query: unknown, signal: AbortSignal) {
    return this.free.run(query, this.config, signal);
  }

  executeFetch(url: unknown, options: FetchOptions = {}) {
    return this.engine.executeFetch(url, options);
  }

  private buildQuotasView() {
    const now = this.now();
    const config = this.config;
    const dayStart = startOfLocalDay(now);
    const monthStart = startOfLocalMonth(now);
    const snapshots = this.db.getQuotaSnapshots();
    const syncStates = this.db.getSyncStates();
    const usageDay = this.db.getAttemptUsage(dayStart);
    const usageMonth = this.db.getAttemptUsage(monthStart);
    const names = [...new Set([...this.providerNames(), ...snapshots.map((s) => s.provider)])];
    const providers = names.map((name) => {
      const def = providerDefinition(name);
      const keyViews = this.keys.listKeyViews(name, config);
      const rawItems = snapshots
        .filter((s) => s.provider === name && s.metric !== 'rate_window')
        .map<QuotaItemView>((s) => ({
          provider: s.provider,
          scope: s.scope,
          keyId: s.key_id,
          metric: s.metric,
          balance: s.balance,
          limit: s.limit_value,
          used: s.used,
          label: s.label,
          shared: !!s.shared,
          details: parseDetails(s.details_json),
          checkedAt: s.checked_at,
        }));
      const items: QuotaItemView[] = [];
      const dedupe = new Map<string, QuotaItemView>();
      for (const item of rawItems) {
        if (item.shared) {
          const key = `${item.scope}|${item.metric}|${item.limit}|${item.used}|${item.balance}`;
          const existing = dedupe.get(key);
          if (existing) {
            existing.sharedBy = (existing.sharedBy ?? 1) + 1;
          } else {
            const copy = { ...item, sharedBy: 1 };
            dedupe.set(key, copy);
            items.push(copy);
          }
        } else {
          items.push(item);
        }
      }
      const officialKnown = rawItems.some((i) => i.balance !== null || i.limit !== null || i.used !== null);
      const dayRows = usageDay.filter((r) => r.provider === name);
      const monthRows = usageMonth.filter((r) => r.provider === name);
      const localKeys = keyViews.map((key) => {
        const day =
          dayRows.find((r) => r.key_id === key.id) ??
          ({ provider: name, key_id: key.id, calls: 0, successes: 0, avg_ms: null } as AttemptUsageRow);
        const month =
          monthRows.find((r) => r.key_id === key.id) ??
          ({ provider: name, key_id: key.id, calls: 0, successes: 0, avg_ms: null } as AttemptUsageRow);
        return {
          id: key.id,
          today: { calls: day.calls, successes: day.successes, avgMs: day.avg_ms },
          month: { calls: month.calls, successes: month.successes, avgMs: month.avg_ms },
        };
      });
      return {
        name,
        label: def?.label ?? name,
        capabilities: def?.capabilities ?? { search: true, fetch: false },
        official: {
          known: officialKnown,
          unknown: !officialKnown,
          items,
          note: officialKnown ? null : '未知（尚无官方额度数据）',
        },
        local: {
          kind: 'local' as const,
          note: '本地调用统计，不代表官方余额',
          today: aggregateUsage(dayRows),
          month: aggregateUsage(monthRows),
          keys: localKeys,
        },
        rateWindows: keyViews
          .filter((k) => k.rateRemaining !== null || k.rateReset !== null)
          .map((k) => ({
            id: k.id,
            remaining: k.rateRemaining,
            reset: k.rateReset,
            checkedAt: k.rateCheckedAt,
          })),
      };
    });
    return {
      generatedAt: now,
      providers,
      snapshots: snapshots.map((s) => ({
        provider: s.provider,
        scope: s.scope,
        keyId: s.key_id,
        metric: s.metric,
        balance: s.balance,
        limit: s.limit_value,
        used: s.used,
        label: s.label,
        shared: !!s.shared,
        details: parseDetails(s.details_json),
        checkedAt: s.checked_at,
      })),
      syncStates: syncStates.map((state) => ({
        provider: state.provider,
        scope: state.scope,
        subject: state.subject,
        lastAttemptAt: state.last_attempt_at,
        lastSuccessAt: state.last_success_at,
        lastCode: state.last_code,
        lastError: state.last_error,
      })),
    };
  }

  overview() {
    const now = this.now();
    const dayStart = startOfLocalDay(now);
    const monthStart = startOfLocalMonth(now);
    const today = this.db.getRequestStats(dayStart);
    const month = this.db.getRequestStats(monthStart);
    const cache = this.db.cacheStats(now);
    const recent = this.db.listLogs({ limit: 8, offset: 0 }).rows.map((row) => this.mapLogRow(row));
    const channels = this.providerNames().map((name) => {
      const def = providerDefinition(name);
      const views = this.keys.listKeyViews(name, this.config);
      return {
        name,
        label: def?.label ?? name,
        keys: views.length,
        availableKeys: views.filter((k) => k.available).length,
        okKeys: views.filter((k) => k.status === 'ok').length,
        searchEnabled: !this.config.disabled_search.includes(name),
        fetchEnabled: !this.config.disabled_fetch.includes(name) && !!def?.capabilities.fetch,
        capabilities: def?.capabilities ?? { search: true, fetch: false },
      };
    });
    const quota = this.buildQuotasView();
    return {
      generatedAt: now,
      today,
      month,
      cache,
      recentLogs: recent,
      channels,
      quotas: quota.providers.map((p) => ({
        name: p.name,
        label: p.label,
        officialKnown: p.official.known,
        officialItems: p.official.items,
        localToday: p.local.today,
      })),
      backupPath: this.db.backup.directory,
      syncIntervalSeconds: this.config.settings.quotaSyncSeconds,
    };
  }

  channelsView() {
    const config = this.config;
    const definitions = listProviderDefinitions();
    const searchOrder = config.search_order.filter((n) => !!providerDefinition(n) && providerDefinition(n)?.capabilities.search);
    const fetchOrder = config.fetch_order.filter((n) => !!providerDefinition(n) && providerDefinition(n)?.capabilities.fetch);
    const allNames = [...new Set([...searchOrder, ...fetchOrder, ...Object.keys(config.channels)])];
    return {
      searchOrder,
      fetchOrder,
      channels: allNames
        .filter((name) => !!providerDefinition(name))
        .map((name) => {
          const def = providerDefinition(name)!;
          const keyViews = this.keys.listKeyViews(name, config);
          return {
            name,
            label: def.label,
            capabilities: def.capabilities,
            searchEnabled: !config.disabled_search.includes(name),
            fetchEnabled: !config.disabled_fetch.includes(name) && def.capabilities.fetch,
            searchPriority: searchOrder.indexOf(name),
            fetchPriority: fetchOrder.indexOf(name),
            keys: keyViews.length,
            okKeys: keyViews.filter((k) => k.status === 'ok').length,
            availableKeys: keyViews.filter((k) => k.available).length,
            quotaSync: def.quotaSync,
          };
        }),
      providerDefinitions: definitions.map((d) => ({
        name: d.name,
        label: d.label,
        capabilities: d.capabilities,
        quotaSync: d.quotaSync,
      })),
    };
  }

  updateChannelOrder(input: { op?: unknown; order?: unknown }) {
    const op = input.op;
    if (op !== 'search' && op !== 'fetch') throw new ApiError(400, '操作类型无效');
    if (!Array.isArray(input.order) || input.order.some((n) => typeof n !== 'string')) {
      throw new ApiError(400, '顺序必须是字符串数组');
    }
    const requested = input.order as string[];
    const next = this.cloneConfig();
    const capability = op === 'search' ? 'search' : 'fetch';
    const allowed = this.providerNames().filter((name) => providerDefinition(name)?.capabilities[capability]);
    for (const name of requested) {
      if (!allowed.includes(name)) throw new ApiError(400, `渠道 ${name} 不支持该操作`);
    }
    const current = op === 'search' ? next.search_order : next.fetch_order;
    const ordered: string[] = [];
    for (const name of requested) if (!ordered.includes(name)) ordered.push(name);
    for (const name of current) if (allowed.includes(name) && !ordered.includes(name)) ordered.push(name);
    for (const name of allowed) if (!ordered.includes(name)) ordered.push(name);
    if (op === 'search') next.search_order = ordered;
    else next.fetch_order = ordered;
    this.commitConfig(next);
    return this.channelsView();
  }

  toggleChannel(input: { name?: unknown; op?: unknown; enabled?: unknown }) {
    const name = input.name;
    const op = input.op;
    const enabled = input.enabled;
    if (typeof name !== 'string' || !providerDefinition(name)) throw new ApiError(400, '未知渠道');
    if (op !== 'search' && op !== 'fetch') throw new ApiError(400, '操作类型无效');
    if (typeof enabled !== 'boolean') throw new ApiError(400, '启用状态无效');
    const def = providerDefinition(name)!;
    if (op === 'fetch' && !def.capabilities.fetch) throw new ApiError(400, '该渠道不支持抓取');
    if (op === 'search' && !def.capabilities.search) throw new ApiError(400, '该渠道不支持搜索');
    const next = this.cloneConfig();
    const listName = op === 'search' ? 'disabled_search' : 'disabled_fetch';
    const set = new Set(next[listName]);
    if (enabled) set.delete(name);
    else set.add(name);
    next[listName] = [...set];
    this.commitConfig(next);
    return this.channelsView();
  }

  keysView(provider?: string) {
    if (provider !== undefined && !providerDefinition(provider)) throw new ApiError(400, '未知渠道');
    const names = provider ? [provider] : this.providerNames();
    return {
      providers: names.map((name) => ({
        name,
        label: providerDefinition(name)?.label ?? name,
        keys: this.keys.listKeyViews(name, this.config),
      })),
    };
  }

  importKeys(input: { provider?: unknown; keys?: unknown }) {
    if (typeof input.provider !== 'string' || !providerDefinition(input.provider)) {
      throw new ApiError(400, '未知渠道');
    }
    const provider = input.provider as string;
    let raw: unknown[];
    if (typeof input.keys === 'string') raw = input.keys.split(/\s+/).filter(Boolean);
    else if (Array.isArray(input.keys)) raw = input.keys;
    else throw new ApiError(400, '密钥格式无效');
    const next = this.cloneConfig();
    const existing = next.channels[provider] ?? [];
    const rawCount = raw.length;
    const candidate: string[] = [];
    for (const item of raw) {
      if (typeof item !== 'string') throw new ApiError(400, '密钥格式无效');
      if (item.length < 10 || item.length > 512 || !/^[\x21-\x7e]+$/.test(item)) {
        throw new ApiError(400, '密钥格式无效');
      }
      if (!candidate.includes(item)) candidate.push(item);
    }
    if (!candidate.length) throw new ApiError(400, '请至少提供一个密钥');
    const added = candidate.filter((k) => !existing.includes(k));
    if (!added.length) return { added: 0, duplicate: rawCount, total: existing.length };
    next.channels[provider] = [...existing, ...added];
    this.commitConfig(next);
    return {
      added: added.length,
      duplicate: rawCount - added.length,
      total: next.channels[provider]?.length ?? 0,
    };
  }

  removeKey(input: { provider?: unknown; id?: unknown }) {
    if (typeof input.provider !== 'string' || !providerDefinition(input.provider)) {
      throw new ApiError(400, '未知渠道');
    }
    if (typeof input.id !== 'string' || !input.id) throw new ApiError(400, '密钥标识无效');
    const provider = input.provider as string;
    const id = input.id;
    const next = this.cloneConfig();
    const current = next.channels[provider] ?? [];
    const filtered = current.filter((key) => keyFingerprint(key) !== id);
    if (filtered.length === current.length) throw new ApiError(404, '密钥不存在');
    next.channels[provider] = filtered;
    this.commitConfig(next);
    this.db.deleteKeyState(provider, id);
    this.db.deleteQuotaSnapshots(provider, id);
    return { removed: true };
  }

  quotasView() {
    return this.buildQuotasView();
  }

  async refreshQuotas(provider?: string) {
    if (provider !== undefined && !providerDefinition(provider)) throw new ApiError(400, '未知渠道');
    await this.quota.refresh(provider);
    return this.buildQuotasView();
  }

  usageView() {
    const now = this.now();
    const dayStart = startOfLocalDay(now);
    const monthStart = startOfLocalMonth(now);
    const weekStart = dayStart - 6 * 86400 * 1000;
    const usage = this.buildQuotasView();
    return {
      generatedAt: now,
      today: this.db.getRequestStats(dayStart),
      month: this.db.getRequestStats(monthStart),
      daily: this.db.getDailyStats(weekStart),
      cache: this.db.cacheStats(now),
      providers: usage.providers.map((p) => ({
        name: p.name,
        label: p.label,
        local: p.local,
      })),
    };
  }

  private mapLogRow(row: LogRow) {
    return {
      id: row.id,
      ts: row.ts,
      op: row.op,
      target: row.target,
      status: row.status,
      ok: !!row.ok,
      durationMs: row.duration_ms,
      provider: row.provider,
      cached: !!row.cached,
      resultCount: row.result_count,
      error: row.error,
      legacy: !!row.legacy,
      attempts: row.attempts,
    };
  }

  logsView(query: Record<string, string | undefined>) {
    const page = Math.max(1, Number.parseInt(query.page ?? '1', 10) || 1);
    const pageSizeRaw = Number.parseInt(query.pageSize ?? '20', 10) || 20;
    const pageSize = Math.min(100, Math.max(5, pageSizeRaw));
    const limit = pageSize;
    const offset = (page - 1) * pageSize;
    const op = query.op === 'search' || query.op === 'fetch' ? query.op : undefined;
    const ok = query.ok === 'true' ? true : query.ok === 'false' ? false : undefined;
    const cached = query.cached === 'true' ? true : query.cached === 'false' ? false : undefined;
    const provider =
      typeof query.provider === 'string' && providerDefinition(query.provider) ? query.provider : undefined;
    const { total, rows } = this.db.listLogs({ limit, offset, op, ok, provider, cached });
    return {
      total,
      page,
      pageSize,
      totalPages: Math.max(1, Math.ceil(total / pageSize)),
      filters: { op: op ?? null, ok: ok ?? null, provider: provider ?? null, cached: cached ?? null },
      rows: rows.map((row) => this.mapLogRow(row)),
    };
  }

  settingsView() {
    return {
      version: '2.0.0',
      settings: this.config.settings,
      paths: {
        home: this.home,
        config: this.configPath,
        database: this.db.dbPath,
        backup: this.db.backup.directory,
      },
      cache: this.db.cacheStats(this.now()),
      engine: {
        sdk: 'search2ai@0.3.2',
        providers: this.engine.providers(),
      },
      providerOrder: {
        search: this.config.search_order,
        fetch: this.config.fetch_order,
      },
      upstreamOverrides: Object.fromEntries(
        Object.entries(this.config.provider_options).map(([name, opts]) => [
          name,
          { baseUrl: opts.base_url ?? null, adminBaseUrl: opts.admin_base_url ?? null },
        ]),
      ),
      tokenConfigured: true,
      exaServiceConfigured: !!this.config.exa_service,
    };
  }

  updateSettings(input: unknown) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new ApiError(400, '设置格式无效');
    }
    const patch = input as Record<string, unknown>;
    const next = this.cloneConfig();
    const allowed = new Set(Object.keys(DEFAULT_SETTINGS));
    for (const [key, rawValue] of Object.entries(patch)) {
      if (!allowed.has(key)) throw new ApiError(400, `未知设置项：${key}`);
      if (typeof rawValue !== 'number' || !Number.isFinite(rawValue)) {
        throw new ApiError(400, `设置项 ${key} 必须是数字`);
      }
      const value = Math.floor(rawValue);
      const [min, max] = SETTING_LIMITS[key as keyof GatewaySettings];
      if (value < min || value > max) throw new ApiError(400, `设置项 ${key} 超出范围 ${min}–${max}`);
      next.settings[key as keyof GatewaySettings] = value;
    }
    this.commitConfig(next);
    return this.settingsView();
  }

  clearCache() {
    const removed = this.db.cacheClear();
    return { removed, cache: this.db.cacheStats(this.now()) };
  }

  async debugSearch(query: unknown) {
    const result = await this.engine.executeSearch(query);
    return { status: result.status, body: result.body, meta: result.meta as ExecMeta };
  }

  async debugFetch(
    url: unknown,
    options: { page?: number; pageSize?: number; keyword?: string } = {},
  ) {
    const result = await this.engine.executeFetch(url, options);
    return {
      status: result.status,
      body: result.body,
      meta: {
        status: result.status,
        ok: result.ok,
        error: result.error,
        attempts: result.attempts,
        logId: result.logId,
        durationMs: result.durationMs,
        provider: result.provider,
        cached: result.cached,
        warnings: result.warnings,
        pageInfo: result.pageInfo ?? null,
        matches: result.matches ?? null,
        keyword: result.keyword ?? null,
        resultCount: result.resultCount,
      },
    };
  }
}
