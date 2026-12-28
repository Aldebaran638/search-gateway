import { createHash } from 'node:crypto';
import type { GatewayConfig, GatewaySettings } from './config.ts';
import type { GatewayDb, KeyStateRow } from './db.ts';

export type KeyStatus = 'pending' | 'ok' | 'auth' | 'forbidden' | 'quota' | 'rate' | 'network' | 'error';

export const KEY_STATUS_LABELS: Record<string, string> = {
  pending: '待验证',
  ok: '正常',
  auth: '密钥失效',
  forbidden: '无权限',
  quota: '额度耗尽',
  rate: '限流',
  network: '网络异常',
  error: '请求异常',
};

export interface KeyCandidate {
  key: string;
  keyId: string;
  lastUsedAt: number;
  index: number;
}

export interface KeyView {
  id: string;
  provider: string;
  status: KeyStatus;
  statusLabel: string;
  statusCode: number | null;
  cooldownUntil: number;
  cooldownRemainingSeconds: number;
  lastUsedAt: number;
  lastCheckedAt: number;
  lastError: string | null;
  rateRemaining: string | null;
  rateReset: string | null;
  rateCheckedAt: number;
  syncCode: number | null;
  syncAt: number;
  available: boolean;
}

export function keyFingerprint(key: string): string {
  return createHash('sha256').update(key).digest('hex').slice(0, 10);
}

export function parseRetryAfterSeconds(value: string | null, now = Date.now()): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (Number.isFinite(seconds)) return Math.min(86400, Math.max(0, seconds));
  }
  const date = Date.parse(trimmed);
  if (!Number.isNaN(date)) {
    const seconds = Math.ceil((date - now) / 1000);
    return Math.min(86400, Math.max(0, seconds));
  }
  return undefined;
}

function parseRetryAfter(value: string | null, fallback: number, now: number): number {
  return parseRetryAfterSeconds(value, now) ?? fallback;
}

export class KeyManager {
  private readonly db: GatewayDb;
  private readonly now: () => number;
  private lastStamp = 0;

  constructor(db: GatewayDb, now: () => number = Date.now) {
    this.db = db;
    this.now = now;
  }

  syncConfig(config: GatewayConfig): void {
    for (const [provider, keys] of Object.entries(config.channels)) {
      this.db.ensureKeys(
        provider,
        keys.map((key) => keyFingerprint(key)),
      );
    }
  }

  candidates(provider: string, config: GatewayConfig): KeyCandidate[] {
    const keys = config.channels[provider] ?? [];
    const now = this.now();
    const seen = new Set<string>();
    const rows: KeyCandidate[] = [];
    keys.forEach((key, index) => {
      const keyId = keyFingerprint(key);
      if (seen.has(keyId)) return;
      seen.add(keyId);
      const state = this.db.getKeyState(provider, keyId);
      const lastUsedAt = Number(state?.last_used_at ?? 0);
      const cooldownUntil = Number(state?.cooldown_until ?? 0);
      if (cooldownUntil > now) return;
      rows.push({ key, keyId, lastUsedAt, index });
    });
    rows.sort((a, b) => a.lastUsedAt - b.lastUsedAt || a.index - b.index);
    return rows;
  }

  markUsed(provider: string, keyId: string): void {
    this.lastStamp = Math.max(this.now(), this.lastStamp + 1);
    this.db.updateKeyState(provider, keyId, { lastUsedAt: this.lastStamp });
  }

  recordResponse(
    provider: string,
    keyId: string,
    status: number,
    headers: Headers,
    settings: GatewaySettings,
  ): void {
    const now = this.now();
    const remaining = headers.get('x-ratelimit-remaining');
    const reset = headers.get('x-ratelimit-reset');
    const ratePatch =
      remaining !== null || reset !== null
        ? {
            rateRemaining: remaining,
            rateReset: reset,
            rateCheckedAt: now,
          }
        : {};
    if (status >= 200 && status < 300) {
      this.db.updateKeyState(provider, keyId, {
        status: 'ok',
        statusCode: status,
        cooldownUntil: 0,
        lastCheckedAt: now,
        lastError: null,
        ...ratePatch,
      });
      return;
    }
    if (status === 400 || status === 404 || status === 422) {
      this.db.updateKeyState(provider, keyId, {
        statusCode: status,
        lastCheckedAt: now,
        lastError: `HTTP ${status}`,
        ...ratePatch,
      });
      return;
    }
    let nextStatus: KeyStatus = 'error';
    let waitSeconds = settings.cooldownNetworkSeconds;
    if (status === 401) {
      nextStatus = 'auth';
      waitSeconds = settings.cooldownAuthSeconds;
    } else if (status === 403) {
      nextStatus = 'forbidden';
      waitSeconds = settings.cooldownAuthSeconds;
    } else if (status === 402 || status === 432) {
      nextStatus = 'quota';
      waitSeconds = settings.quotaExhaustedSeconds;
    } else if (status === 429) {
      nextStatus = 'rate';
      waitSeconds = parseRetryAfter(headers.get('retry-after'), settings.cooldownRateSeconds, now);
    } else if (status >= 500) {
      nextStatus = 'network';
      waitSeconds = settings.cooldownNetworkSeconds;
    }
    this.db.updateKeyState(provider, keyId, {
      status: nextStatus,
      statusCode: status,
      cooldownUntil: now + Math.max(0, waitSeconds) * 1000,
      lastCheckedAt: now,
      lastError: `HTTP ${status}`,
      ...ratePatch,
    });
  }

  recordNetworkError(provider: string, keyId: string, error: unknown, settings: GatewaySettings): void {
    const now = this.now();
    const message = error instanceof Error ? error.message : String(error);
    this.db.updateKeyState(provider, keyId, {
      status: 'network',
      statusCode: 0,
      cooldownUntil: now + Math.max(0, settings.cooldownNetworkSeconds) * 1000,
      lastCheckedAt: now,
      lastError: message.slice(0, 200),
    });
  }

  markAuthFailure(provider: string, keyId: string, status: number, settings: GatewaySettings): void {
    const now = this.now();
    this.db.updateKeyState(provider, keyId, {
      status: status === 403 ? 'forbidden' : 'auth',
      statusCode: status,
      cooldownUntil: now + Math.max(0, settings.cooldownAuthSeconds) * 1000,
      lastCheckedAt: now,
      lastError: `HTTP ${status}`,
    });
  }

  markQuotaExhausted(provider: string, keyId: string, settings: GatewaySettings, reason: string): void {
    const now = this.now();
    this.db.updateKeyState(provider, keyId, {
      status: 'quota',
      statusCode: 432,
      cooldownUntil: now + Math.max(0, settings.quotaExhaustedSeconds) * 1000,
      lastCheckedAt: now,
      lastError: reason.slice(0, 200),
    });
  }

  markSyncOk(provider: string, keyId: string): void {
    const now = this.now();
    const state = this.db.getKeyState(provider, keyId);
    const patch: Parameters<GatewayDb['updateKeyState']>[2] = { syncCode: 200, syncAt: now };
    if (!state || state.status === 'pending' || state.status === 'auth' || state.status === 'forbidden' || state.status === 'quota') {
      const cooldownExpiredOrQuota = state?.cooldown_until ?? 0;
      // 同步到有效额度后解除失效/耗尽状态，允许重新参与轮换
      patch.status = 'ok';
      patch.cooldownUntil = 0;
      patch.lastError = null;
      patch.lastCheckedAt = now;
      void cooldownExpiredOrQuota;
    }
    this.db.updateKeyState(provider, keyId, patch);
  }

  markSyncError(provider: string, keyId: string, status: number, message: string): void {
    this.db.updateKeyState(provider, keyId, {
      syncCode: status,
      syncAt: this.now(),
      lastError: message.slice(0, 200),
    });
  }

  listKeyViews(provider: string, config: GatewayConfig): KeyView[] {
    const keys = config.channels[provider] ?? [];
    const now = this.now();
    const seen = new Set<string>();
    const views: KeyView[] = [];
    for (const key of keys) {
      const id = keyFingerprint(key);
      if (seen.has(id)) continue;
      seen.add(id);
      const state = this.db.getKeyState(provider, id);
      views.push(this.toView(provider, id, state, now));
    }
    return views;
  }

  getKeyView(provider: string, keyId: string): KeyView {
    const state = this.db.getKeyState(provider, keyId);
    return this.toView(provider, keyId, state, this.now());
  }

  private toView(provider: string, keyId: string, state: KeyStateRow | undefined, now: number): KeyView {
    const rawStatus = (state?.status ?? 'pending') as KeyStatus;
    const status: KeyStatus = rawStatus in KEY_STATUS_LABELS ? rawStatus : 'pending';
    const cooldownUntil = Number(state?.cooldown_until ?? 0);
    return {
      id: keyId,
      provider,
      status,
      statusLabel: KEY_STATUS_LABELS[status] ?? status,
      statusCode: state?.status_code ?? null,
      cooldownUntil,
      cooldownRemainingSeconds: Math.max(0, Math.ceil((cooldownUntil - now) / 1000)),
      lastUsedAt: Number(state?.last_used_at ?? 0),
      lastCheckedAt: Number(state?.last_checked_at ?? 0),
      lastError: state?.last_error ?? null,
      rateRemaining: state?.rate_remaining ?? null,
      rateReset: state?.rate_reset ?? null,
      rateCheckedAt: Number(state?.rate_checked_at ?? 0),
      syncCode: state?.sync_code ?? null,
      syncAt: Number(state?.sync_at ?? 0),
      available: cooldownUntil <= now,
    };
  }
}
