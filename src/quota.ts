import type { GatewayConfig } from './config.ts';
import type { GatewayDb } from './db.ts';
import { keyFingerprint, type KeyManager } from './keys.ts';
import { providerAdminBaseUrl, providerBaseUrl, providerDefinition } from './providers.ts';

type FetchLike = typeof fetch;

interface JsonResult {
  status: number;
  body: Record<string, unknown> | null;
  error?: string;
}

function finiteNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function formatAmount(n: number): string {
  if (Number.isInteger(n)) return String(n);
  return String(Math.round(n * 100) / 100);
}

function safeError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/\s+/g, ' ').slice(0, 180);
}

export class QuotaSyncer {
  private readonly db: GatewayDb;
  private readonly getConfig: () => GatewayConfig;
  private readonly keys: KeyManager;
  private readonly fetchImpl: FetchLike;
  private readonly now: () => number;
  private lock: Promise<void> = Promise.resolve();
  private scheduled = new Set<string>();
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    db: GatewayDb,
    getConfig: () => GatewayConfig,
    keys: KeyManager,
    fetchImpl: FetchLike = globalThis.fetch,
    now: () => number = Date.now,
  ) {
    this.db = db;
    this.getConfig = getConfig;
    this.keys = keys;
    this.fetchImpl = fetchImpl;
    this.now = now;
  }

  private hasQuotaSync(name: string): boolean {
    const def = providerDefinition(name);
    if (!def) return false;
    return def.quotaSync === 'tavily' || def.quotaSync === 'exa-team';
  }

  /** 调用成功后异步触发，不阻塞响应，自动合并重复请求。 */
  trigger(name: string): void {
    if (!this.hasQuotaSync(name)) return;
    this.scheduled.add(name);
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      const names = [...this.scheduled];
      this.scheduled.clear();
      void (async () => {
        for (const n of names) {
          try {
            await this.refresh(n);
          } catch {
            /* 同步失败记录在数据库状态中，不抛出到后台循环 */
          }
        }
      })();
    }, 0);
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.scheduled.clear();
  }

  refresh(provider?: string): Promise<void> {
    const run = async (): Promise<void> => {
      const config = this.getConfig();
      const names = provider ? [provider] : Object.keys(config.channels);
      for (const name of names) {
        const def = providerDefinition(name);
        if (!def) continue;
        if (def.quotaSync === 'tavily') {
          for (const key of config.channels[name] ?? []) {
            await this.syncTavilyKey(name, key, config);
          }
        } else if (def.quotaSync === 'exa-team') {
          if (config.exa_service) await this.syncExaTeam(config);
        }
      }
    };
    this.lock = this.lock.then(run, run);
    return this.lock;
  }

  private async requestJson(url: string, headers: Record<string, string>): Promise<JsonResult> {
    try {
      const response = await this.fetchImpl(url, {
        method: 'GET',
        headers: { Accept: 'application/json', ...headers },
        redirect: 'error',
        signal: AbortSignal.timeout(10000),
      });
      if (response.ok) {
        let parsed: unknown;
        try {
          parsed = await response.json();
        } catch {
          return { status: 502, body: null, error: '响应不是有效 JSON' };
        }
        return {
          status: response.status,
          body: parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null,
        };
      }
      await response.body?.cancel().catch(() => undefined);
      return { status: response.status, body: null, error: `HTTP ${response.status}` };
    } catch (error) {
      return { status: 0, body: null, error: safeError(error) };
    }
  }

  private async syncTavilyKey(provider: string, key: string, config: GatewayConfig): Promise<void> {
    const base = providerBaseUrl(provider, config);
    if (!base) return;
    const keyId = keyFingerprint(key);
    const settings = config.settings;
    const attemptedAt = this.now();
    const result = await this.requestJson(`${base}/usage`, { Authorization: `Bearer ${key}` });
    if (result.status === 0) {
      this.keys.markSyncError(provider, keyId, 0, result.error ?? '网络异常');
      this.db.upsertSyncState({
        provider,
        scope: 'key',
        subject: keyId,
        attemptAt: attemptedAt,
        code: 0,
        error: result.error ?? '网络异常',
      });
      return;
    }
    if (result.status === 401 || result.status === 403) {
      this.keys.markAuthFailure(provider, keyId, result.status, settings);
      this.keys.markSyncError(provider, keyId, result.status, `HTTP ${result.status}`);
      this.db.upsertSyncState({
        provider,
        scope: 'key',
        subject: keyId,
        attemptAt: attemptedAt,
        code: result.status,
        error: `HTTP ${result.status}`,
      });
      return;
    }
    if (!result.body || result.status < 200 || result.status >= 300) {
      const message = result.error ?? `HTTP ${result.status}`;
      this.keys.markSyncError(provider, keyId, result.status, message);
      this.db.upsertSyncState({
        provider,
        scope: 'key',
        subject: keyId,
        attemptAt: attemptedAt,
        code: result.status,
        error: message,
      });
      return;
    }
    const checkedAt = this.now();
    const account = result.body.account && typeof result.body.account === 'object'
      ? (result.body.account as Record<string, unknown>)
      : null;
    const keyInfo = result.body.key && typeof result.body.key === 'object'
      ? (result.body.key as Record<string, unknown>)
      : null;
    let exhaustedReason: string | null = null;

    if (account) {
      const planLimit = finiteNumber(account.plan_limit);
      const planUsage = finiteNumber(account.plan_usage);
      if (planLimit !== null && planUsage !== null) {
        const remaining = Math.max(0, planLimit - planUsage);
        this.db.upsertQuotaSnapshot({
          provider,
          subject: `account:${keyId}`,
          scope: 'account',
          keyId,
          metric: 'plan',
          balance: remaining,
          limit: planLimit,
          used: planUsage,
          label: `套餐剩余 ${formatAmount(remaining)} / ${formatAmount(planLimit)}`,
          shared: true,
          details: { plan_limit: planLimit, plan_usage: planUsage },
          checkedAt,
        });
        if (planLimit > 0 && remaining <= 0) exhaustedReason = '套餐额度已用尽';
      }
    }
    if (keyInfo) {
      const keyLimit = finiteNumber(keyInfo.limit);
      const keyUsage = finiteNumber(keyInfo.usage);
      if (keyLimit !== null && keyUsage !== null) {
        const remaining = Math.max(0, keyLimit - keyUsage);
        this.db.upsertQuotaSnapshot({
          provider,
          subject: `key:${keyId}`,
          scope: 'key',
          keyId,
          metric: 'key_limit',
          balance: remaining,
          limit: keyLimit,
          used: keyUsage,
          label: `Key ${formatAmount(keyUsage)} / ${formatAmount(keyLimit)}`,
          shared: false,
          details: { limit: keyLimit, usage: keyUsage },
          checkedAt,
        });
        if (keyLimit > 0 && remaining <= 0) exhaustedReason = exhaustedReason ?? 'Key 额度已用尽';
      }
    }
    this.db.upsertSyncState({
      provider,
      scope: 'key',
      subject: keyId,
      attemptAt: attemptedAt,
      successAt: checkedAt,
      code: 200,
      error: null,
    });
    if (exhaustedReason) {
      this.keys.markQuotaExhausted(provider, keyId, settings, exhaustedReason);
      this.keys.markSyncError(provider, keyId, 200, exhaustedReason);
    } else {
      this.keys.markSyncOk(provider, keyId);
    }
  }

  private async syncExaTeam(config: GatewayConfig): Promise<void> {
    const serviceKey = config.exa_service;
    if (!serviceKey) return;
    const base = providerAdminBaseUrl('exa', config);
    if (!base) return;
    const attemptedAt = this.now();
    const result = await this.requestJson(`${base}/team-management/credits`, { 'x-api-key': serviceKey });
    if (!result.body || result.status !== 200) {
      this.db.upsertSyncState({
        provider: 'exa',
        scope: 'team',
        subject: 'team',
        attemptAt: attemptedAt,
        code: result.status,
        error: result.error ?? `HTTP ${result.status}`,
      });
      return;
    }
    const credits = finiteNumber(result.body.credits_usd);
    if (credits === null) {
      this.db.upsertSyncState({
        provider: 'exa',
        scope: 'team',
        subject: 'team',
        attemptAt: attemptedAt,
        code: 502,
        error: '响应缺少 credits_usd',
      });
      return;
    }
    const checkedAt = this.now();
    this.db.upsertQuotaSnapshot({
      provider: 'exa',
      subject: 'team',
      scope: 'team',
      keyId: null,
      metric: 'team_credits',
      balance: credits,
      limit: null,
      used: null,
      label: `团队余额 $${formatAmount(credits)}`,
      shared: true,
      details: { credits_usd: credits },
      checkedAt,
    });
    this.db.upsertSyncState({
      provider: 'exa',
      scope: 'team',
      subject: 'team',
      attemptAt: attemptedAt,
      successAt: checkedAt,
      code: 200,
      error: null,
    });
  }
}
