import { chmodSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { backupOnce, type BackupResult } from './config.ts';

export interface AttemptRecord {
  provider: string;
  keyId: string | null;
  status: number;
  durationMs?: number;
  error?: string;
}

export interface LogEntry {
  ts: number;
  op: 'search' | 'fetch';
  target: string;
  status: number;
  ok: boolean;
  durationMs: number;
  provider: string | null;
  cached: boolean;
  resultCount: number | null;
  error: string | null;
  attempts: AttemptRecord[];
}

export interface KeyStateRow {
  provider: string;
  key_id: string;
  status: string;
  status_code: number | null;
  cooldown_until: number;
  last_used_at: number;
  last_checked_at: number;
  last_error: string | null;
  rate_remaining: string | null;
  rate_reset: string | null;
  rate_checked_at: number;
  sync_code: number | null;
  sync_at: number;
}

export interface KeyStatePatch {
  status?: string;
  statusCode?: number | null;
  cooldownUntil?: number;
  lastCheckedAt?: number;
  lastError?: string | null;
  rateRemaining?: string | null;
  rateReset?: string | null;
  rateCheckedAt?: number;
  syncCode?: number | null;
  syncAt?: number;
  lastUsedAt?: number;
}

export interface QuotaSnapshotRow {
  provider: string;
  subject: string;
  scope: string;
  key_id: string | null;
  metric: string;
  balance: number | null;
  limit_value: number | null;
  used: number | null;
  label: string;
  shared: number;
  details_json: string | null;
  checked_at: number;
}

export interface QuotaSnapshotInput {
  provider: string;
  subject: string;
  scope: string;
  keyId: string | null;
  metric: string;
  balance: number | null;
  limit: number | null;
  used: number | null;
  label: string;
  shared: boolean;
  details?: Record<string, unknown>;
  checkedAt: number;
}

export interface SyncStateRow {
  provider: string;
  scope: string;
  subject: string;
  last_attempt_at: number;
  last_success_at: number;
  last_code: number | null;
  last_error: string | null;
}

export interface LogRow {
  id: number;
  ts: number;
  op: string;
  target: string;
  status: number;
  ok: number;
  duration_ms: number;
  provider: string | null;
  cached: number;
  result_count: number | null;
  error: string | null;
  attempts_json: string;
  legacy: number;
  attempts: AttemptRecord[];
}

export interface AttemptUsageRow {
  provider: string;
  key_id: string | null;
  calls: number;
  successes: number;
  avg_ms: number | null;
}

export class GatewayDb {
  readonly db: DatabaseSync;
  readonly backup: BackupResult;
  readonly dbPath: string;

  constructor(home: string) {
    mkdirSync(home, { recursive: true, mode: 0o700 });
    this.backup = backupOnce(home);
    this.dbPath = join(home, 'gateway.sqlite');
    const existed = existsSync(this.dbPath);
    this.db = new DatabaseSync(this.dbPath);
    if (!existed) chmodSync(this.dbPath, 0o600);
    this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON;');
    this.migrate();
  }

  close(): void {
    this.db.close();
  }

  private migrate(): void {
    this.db.exec('BEGIN');
    try {
      this.db.exec(`
      CREATE TABLE IF NOT EXISTS meta(
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS request_logs(
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        op TEXT NOT NULL,
        target TEXT NOT NULL,
        status INTEGER NOT NULL,
        ok INTEGER NOT NULL,
        duration_ms INTEGER NOT NULL,
        provider TEXT,
        cached INTEGER NOT NULL DEFAULT 0,
        result_count INTEGER,
        error TEXT,
        attempts_json TEXT NOT NULL DEFAULT '[]',
        legacy INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_request_logs_ts ON request_logs(ts);
      CREATE INDEX IF NOT EXISTS idx_request_logs_op_ts ON request_logs(op, ts);
      CREATE TABLE IF NOT EXISTS attempts(
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        log_id INTEGER NOT NULL,
        provider TEXT NOT NULL,
        key_id TEXT,
        status INTEGER NOT NULL,
        duration_ms INTEGER,
        error TEXT,
        created_at INTEGER NOT NULL,
        FOREIGN KEY(log_id) REFERENCES request_logs(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_attempts_log ON attempts(log_id);
      CREATE INDEX IF NOT EXISTS idx_attempts_key_time ON attempts(provider, key_id, created_at);
      CREATE TABLE IF NOT EXISTS key_state(
        provider TEXT NOT NULL,
        key_id TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        status_code INTEGER,
        cooldown_until INTEGER NOT NULL DEFAULT 0,
        last_used_at INTEGER NOT NULL DEFAULT 0,
        last_checked_at INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        rate_remaining TEXT,
        rate_reset TEXT,
        rate_checked_at INTEGER NOT NULL DEFAULT 0,
        sync_code INTEGER,
        sync_at INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(provider, key_id)
      );
      CREATE TABLE IF NOT EXISTS quota_snapshots(
        provider TEXT NOT NULL,
        subject TEXT NOT NULL,
        scope TEXT NOT NULL,
        key_id TEXT,
        metric TEXT NOT NULL,
        balance REAL,
        limit_value REAL,
        used REAL,
        label TEXT NOT NULL,
        shared INTEGER NOT NULL DEFAULT 0,
        details_json TEXT,
        checked_at INTEGER NOT NULL,
        PRIMARY KEY(provider, subject, metric)
      );
      CREATE TABLE IF NOT EXISTS quota_sync_state(
        provider TEXT NOT NULL,
        scope TEXT NOT NULL,
        subject TEXT NOT NULL,
        last_attempt_at INTEGER NOT NULL DEFAULT 0,
        last_success_at INTEGER NOT NULL DEFAULT 0,
        last_code INTEGER,
        last_error TEXT,
        PRIMARY KEY(provider, scope, subject)
      );
      CREATE TABLE IF NOT EXISTS cache(
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        hits INTEGER NOT NULL DEFAULT 0,
        size INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_cache_expires ON cache(expires_at);
    `);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    this.importLegacyLogs();
  }

  private importLegacyLogs(): void {
    const done = this.getMeta('legacy_logs_imported');
    // 备份目录位于 <home>/backups/migration-...；原始旧库在同一 home 根目录
    const home = dirname(this.dbPath);
    const sourcePath = join(home, 'logs.sqlite');
    if (done || !existsSync(sourcePath)) return;
    let legacy: DatabaseSync | null = null;
    try {
      legacy = new DatabaseSync(sourcePath, { readOnly: true });
      const table = legacy
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='logs'")
        .get() as { name?: string } | undefined;
      if (!table?.name) {
        this.setMeta('legacy_logs_imported', String(Date.now()));
        return;
      }
      const rows = legacy
        .prepare('SELECT ts, q, ms, ok, attempts FROM logs ORDER BY rowid ASC')
        .all() as { ts: number; q: string; ms: number; ok: number; attempts: string }[];
      if (!rows.length) {
        this.setMeta('legacy_logs_imported', String(Date.now()));
        return;
      }
      const insertLog = this.db.prepare(
        `INSERT INTO request_logs(ts,op,target,status,ok,duration_ms,provider,cached,result_count,error,attempts_json,legacy)
         VALUES(?,?,?,?,?,?,?,0,NULL,?,?,1)`,
      );
      const insertAttempt = this.db.prepare(
        `INSERT INTO attempts(log_id,provider,key_id,status,duration_ms,error,created_at)
         VALUES(?,?,?,?,NULL,NULL,?)`,
      );
      this.db.exec('BEGIN');
      try {
        for (const row of rows) {
          const rawTarget = typeof row.q === 'string' ? row.q : String(row.q ?? '');
          const isFetch = rawTarget.startsWith('[fetch] ');
          const op = isFetch ? 'fetch' : 'search';
          const target = rawTarget.replace(/^\[(?:search|fetch)\]\s?/, '');
          let tuples: unknown = [];
          try {
            tuples = JSON.parse(typeof row.attempts === 'string' ? row.attempts : '[]');
          } catch {
            tuples = [];
          }
          const parsed: AttemptRecord[] = [];
          if (Array.isArray(tuples)) {
            for (const tuple of tuples) {
              if (Array.isArray(tuple) && typeof tuple[0] === 'string' && typeof tuple[2] === 'number') {
                parsed.push({ provider: tuple[0], keyId: typeof tuple[1] === 'string' ? tuple[1] : null, status: tuple[2] });
              }
            }
          }
          const ok = row.ok ? 1 : 0;
          const status = ok ? 200 : parsed.length && parsed[parsed.length - 1].status === 400 ? 400 : 503;
          const provider = parsed.length ? parsed[parsed.length - 1].provider : null;
          const tsMs = Number(row.ts) < 100000000000 ? Number(row.ts) * 1000 : Number(row.ts);
          const result = insertLog.run(
            tsMs,
            op,
            target,
            status,
            ok,
            Number(row.ms) || 0,
            provider,
            ok ? null : op === 'fetch' ? '抓取失败' : '搜索失败',
            JSON.stringify(parsed.map((a) => [a.provider, a.keyId, a.status])),
          );
          const logId = Number(result.lastInsertRowid);
          for (const attempt of parsed) {
            insertAttempt.run(logId, attempt.provider, attempt.keyId, attempt.status, tsMs);
          }
        }
        this.db.exec('COMMIT');
      } catch (error) {
        this.db.exec('ROLLBACK');
        throw error;
      }
      this.setMeta('legacy_logs_imported', String(Date.now()));
    } catch (error) {
      // 旧库损坏或结构不同不应阻止新服务启动，但保留原始备份
      this.setMeta('legacy_logs_import_error', String(error));
    } finally {
      legacy?.close();
    }
  }

  getMeta(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM meta WHERE key=?').get(key) as { value?: string } | undefined;
    return row?.value ?? null;
  }

  setMeta(key: string, value: string): void {
    this.db
      .prepare('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
      .run(key, value);
  }

  ensureKeys(provider: string, keyIds: string[]): void {
    const stmt = this.db.prepare(
      `INSERT INTO key_state(provider,key_id,status) VALUES(?,?,'pending') ON CONFLICT(provider,key_id) DO NOTHING`,
    );
    for (const keyId of keyIds) stmt.run(provider, keyId);
  }

  getKeyState(provider: string, keyId: string): KeyStateRow | undefined {
    return this.db
      .prepare('SELECT * FROM key_state WHERE provider=? AND key_id=?')
      .get(provider, keyId) as unknown as KeyStateRow | undefined;
  }

  deleteKeyState(provider: string, keyId: string): void {
    this.db.prepare('DELETE FROM key_state WHERE provider=? AND key_id=?').run(provider, keyId);
    this.db.prepare('DELETE FROM quota_sync_state WHERE provider=? AND subject=?').run(provider, keyId);
  }

  getKeyStates(provider?: string): KeyStateRow[] {
    const rows = provider
      ? this.db.prepare('SELECT * FROM key_state WHERE provider=?').all(provider)
      : this.db.prepare('SELECT * FROM key_state').all();
    return rows as unknown as KeyStateRow[];
  }

  updateKeyState(provider: string, keyId: string, patch: KeyStatePatch): void {
    const fields: string[] = [];
    const values: (string | number | null)[] = [];
    const map: [keyof KeyStatePatch, string][] = [
      ['status', 'status'],
      ['statusCode', 'status_code'],
      ['cooldownUntil', 'cooldown_until'],
      ['lastUsedAt', 'last_used_at'],
      ['lastCheckedAt', 'last_checked_at'],
      ['lastError', 'last_error'],
      ['rateRemaining', 'rate_remaining'],
      ['rateReset', 'rate_reset'],
      ['rateCheckedAt', 'rate_checked_at'],
      ['syncCode', 'sync_code'],
      ['syncAt', 'sync_at'],
    ];
    for (const [key, column] of map) {
      if (key in patch) {
        fields.push(`${column}=?`);
        const value = patch[key];
        values.push((value ?? null) as string | number | null);
      }
    }
    if (!fields.length) return;
    values.push(provider, keyId);
    this.db.prepare(`UPDATE key_state SET ${fields.join(',')} WHERE provider=? AND key_id=?`).run(...values);
  }

  insertLog(entry: LogEntry): number {
    const insertLogStmt = this.db.prepare(
      `INSERT INTO request_logs(ts,op,target,status,ok,duration_ms,provider,cached,result_count,error,attempts_json,legacy)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,0)`,
    );
    const insertAttemptStmt = this.db.prepare(
      `INSERT INTO attempts(log_id,provider,key_id,status,duration_ms,error,created_at) VALUES(?,?,?,?,?,?,?)`,
    );
    const tuples = entry.attempts.map((a) => [a.provider, a.keyId, a.status]);
    let id = 0;
    this.db.exec('BEGIN');
    try {
      const result = insertLogStmt.run(
        entry.ts,
        entry.op,
        entry.target,
        entry.status,
        entry.ok ? 1 : 0,
        entry.durationMs,
        entry.provider,
        entry.cached ? 1 : 0,
        entry.resultCount,
        entry.error,
        JSON.stringify(tuples),
      );
      id = Number(result.lastInsertRowid);
      for (const attempt of entry.attempts) {
        insertAttemptStmt.run(
          id,
          attempt.provider,
          attempt.keyId,
          attempt.status,
          attempt.durationMs ?? null,
          attempt.error ?? null,
          entry.ts,
        );
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    return id;
  }

  pruneLogs(cutoffTs: number): number {
    const result = this.db.prepare('DELETE FROM request_logs WHERE ts < ?').run(cutoffTs);
    return Number(result.changes ?? 0);
  }

  listLogs(options: {
    limit: number;
    offset: number;
    op?: string;
    ok?: boolean;
    provider?: string;
    cached?: boolean;
  }): { total: number; rows: LogRow[] } {
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (options.op) {
      where.push('op=?');
      params.push(options.op);
    }
    if (options.ok !== undefined) {
      where.push('ok=?');
      params.push(options.ok ? 1 : 0);
    }
    if (options.provider) {
      where.push('provider=?');
      params.push(options.provider);
    }
    if (options.cached !== undefined) {
      where.push('cached=?');
      params.push(options.cached ? 1 : 0);
    }
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const totalRow = this.db
      .prepare(`SELECT COUNT(*) AS count FROM request_logs ${clause}`)
      .get(...params) as { count?: number } | undefined;
    const rawRows = this.db
      .prepare(`SELECT * FROM request_logs ${clause} ORDER BY id DESC LIMIT ? OFFSET ?`)
      .all(...params, options.limit, options.offset) as unknown as Omit<LogRow, 'attempts'>[];
    const rows: LogRow[] = rawRows.map((row) => {
      let attempts: AttemptRecord[] = [];
      try {
        const tuples = JSON.parse(row.attempts_json);
        if (Array.isArray(tuples)) {
          attempts = tuples
            .filter((t): t is [string, string | null, number] => Array.isArray(t) && typeof t[0] === 'string' && typeof t[2] === 'number')
            .map((t) => ({ provider: t[0], keyId: typeof t[1] === 'string' ? t[1] : null, status: t[2] }));
        }
      } catch {
        attempts = [];
      }
      return { ...row, attempts };
    });
    return { total: Number(totalRow?.count ?? 0), rows };
  }

  getRequestStats(sinceTs: number): {
    total: number;
    ok: number;
    cached: number;
    avgMs: number | null;
    providers: { provider: string | null; count: number; ok: number; avgMs: number | null }[];
  } {
    const summary = this.db
      .prepare(
        `SELECT COUNT(*) AS total,
                COALESCE(SUM(ok),0) AS ok,
                COALESCE(SUM(cached),0) AS cached,
                AVG(duration_ms) AS avg_ms
         FROM request_logs WHERE ts >= ?`,
      )
      .get(sinceTs) as { total?: number; ok?: number; cached?: number; avg_ms?: number | null } | undefined;
    const providers = this.db
      .prepare(
        `SELECT provider, COUNT(*) AS count, COALESCE(SUM(ok),0) AS ok, AVG(duration_ms) AS avg_ms
         FROM request_logs WHERE ts >= ? GROUP BY provider ORDER BY count DESC`,
      )
      .all(sinceTs) as unknown as { provider: string | null; count: number; ok: number; avg_ms: number | null }[];
    return {
      total: Number(summary?.total ?? 0),
      ok: Number(summary?.ok ?? 0),
      cached: Number(summary?.cached ?? 0),
      avgMs: summary?.avg_ms === null || summary?.avg_ms === undefined ? null : Number(summary.avg_ms),
      providers: providers.map((row) => ({
        provider: row.provider,
        count: Number(row.count),
        ok: Number(row.ok),
        avgMs: row.avg_ms === null ? null : Number(row.avg_ms),
      })),
    };
  }

  getDailyStats(sinceTs: number): { day: string; total: number; ok: number; cached: number; avgMs: number | null }[] {
    const rows = this.db
      .prepare(
        `SELECT date(ts/1000,'unixepoch','localtime') AS day,
                COUNT(*) AS total,
                COALESCE(SUM(ok),0) AS ok,
                COALESCE(SUM(cached),0) AS cached,
                AVG(duration_ms) AS avg_ms
         FROM request_logs WHERE ts >= ? GROUP BY day ORDER BY day ASC`,
      )
      .all(sinceTs) as unknown as {
      day: string;
      total: number;
      ok: number;
      cached: number;
      avg_ms: number | null;
    }[];
    return rows.map((row) => ({
      day: row.day,
      total: Number(row.total),
      ok: Number(row.ok),
      cached: Number(row.cached),
      avgMs: row.avg_ms === null ? null : Number(row.avg_ms),
    }));
  }

  getAttemptUsage(sinceTs: number): AttemptUsageRow[] {
    const rows = this.db
      .prepare(
        `SELECT provider, key_id, COUNT(*) AS calls,
                SUM(CASE WHEN status >= 200 AND status < 300 THEN 1 ELSE 0 END) AS successes,
                AVG(duration_ms) AS avg_ms
         FROM attempts WHERE created_at >= ? GROUP BY provider, key_id ORDER BY provider, key_id`,
      )
      .all(sinceTs) as unknown as {
      provider: string;
      key_id: string | null;
      calls: number;
      successes: number;
      avg_ms: number | null;
    }[];
    return rows.map((row) => ({
      provider: row.provider,
      key_id: row.key_id,
      calls: Number(row.calls),
      successes: Number(row.successes),
      avg_ms: row.avg_ms === null ? null : Number(row.avg_ms),
    }));
  }

  cacheGet(key: string, now: number): string | null {
    const row = this.db.prepare('SELECT value, expires_at FROM cache WHERE key=?').get(key) as
      | { value?: string; expires_at?: number }
      | undefined;
    if (!row) return null;
    if (Number(row.expires_at) <= now) {
      this.db.prepare('DELETE FROM cache WHERE key=?').run(key);
      return null;
    }
    this.db.prepare('UPDATE cache SET hits=hits+1 WHERE key=?').run(key);
    return row.value ?? null;
  }

  cacheSet(key: string, value: string, ttlSeconds: number, now: number): void {
    if (ttlSeconds <= 0) {
      this.db.prepare('DELETE FROM cache WHERE key=?').run(key);
      return;
    }
    const size = Buffer.byteLength(value, 'utf8');
    this.db
      .prepare(
        `INSERT INTO cache(key,value,created_at,expires_at,hits,size) VALUES(?,?,?,?,0,?)
         ON CONFLICT(key) DO UPDATE SET value=excluded.value, created_at=excluded.created_at,
           expires_at=excluded.expires_at, size=excluded.size`,
      )
      .run(key, value, now, now + ttlSeconds * 1000, size);
  }

  cacheClear(): number {
    const result = this.db.prepare('DELETE FROM cache').run();
    return Number(result.changes ?? 0);
  }

  cacheStats(now: number): { entries: number; bytes: number; expired: number } {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS entries,
                COALESCE(SUM(size),0) AS bytes,
                COALESCE(SUM(CASE WHEN expires_at <= ? THEN 1 ELSE 0 END),0) AS expired
         FROM cache`,
      )
      .get(now) as { entries?: number; bytes?: number; expired?: number } | undefined;
    return {
      entries: Number(row?.entries ?? 0),
      bytes: Number(row?.bytes ?? 0),
      expired: Number(row?.expired ?? 0),
    };
  }

  upsertQuotaSnapshot(snapshot: QuotaSnapshotInput): void {
    this.db
      .prepare(
        `INSERT INTO quota_snapshots(provider,subject,scope,key_id,metric,balance,limit_value,used,label,shared,details_json,checked_at)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(provider,subject,metric) DO UPDATE SET
           scope=excluded.scope, key_id=excluded.key_id, balance=excluded.balance,
           limit_value=excluded.limit_value, used=excluded.used, label=excluded.label,
           shared=excluded.shared, details_json=excluded.details_json, checked_at=excluded.checked_at`,
      )
      .run(
        snapshot.provider,
        snapshot.subject,
        snapshot.scope,
        snapshot.keyId,
        snapshot.metric,
        snapshot.balance,
        snapshot.limit,
        snapshot.used,
        snapshot.label,
        snapshot.shared ? 1 : 0,
        snapshot.details ? JSON.stringify(snapshot.details) : null,
        snapshot.checkedAt,
      );
  }

  getQuotaSnapshots(provider?: string): QuotaSnapshotRow[] {
    const rows = provider
      ? this.db.prepare('SELECT * FROM quota_snapshots WHERE provider=? ORDER BY provider, scope, subject, metric').all(provider)
      : this.db.prepare('SELECT * FROM quota_snapshots ORDER BY provider, scope, subject, metric').all();
    return rows as unknown as QuotaSnapshotRow[];
  }

  deleteQuotaSnapshots(provider: string, keyId: string): void {
    this.db.prepare('DELETE FROM quota_snapshots WHERE provider=? AND key_id=?').run(provider, keyId);
  }

  upsertSyncState(state: {
    provider: string;
    scope: string;
    subject: string;
    attemptAt: number;
    successAt?: number;
    code?: number | null;
    error?: string | null;
  }): void {
    this.db
      .prepare(
        `INSERT INTO quota_sync_state(provider,scope,subject,last_attempt_at,last_success_at,last_code,last_error)
         VALUES(?,?,?,?,?,?,?)
         ON CONFLICT(provider,scope,subject) DO UPDATE SET
           last_attempt_at=excluded.last_attempt_at,
           last_success_at=CASE WHEN excluded.last_success_at > 0 THEN excluded.last_success_at ELSE quota_sync_state.last_success_at END,
           last_code=excluded.last_code,
           last_error=excluded.last_error`,
      )
      .run(
        state.provider,
        state.scope,
        state.subject,
        state.attemptAt,
        state.successAt ?? 0,
        state.code ?? null,
        state.error ?? null,
      );
  }

  getSyncStates(provider?: string): SyncStateRow[] {
    const rows = provider
      ? this.db.prepare('SELECT * FROM quota_sync_state WHERE provider=? ORDER BY provider, scope, subject').all(provider)
      : this.db.prepare('SELECT * FROM quota_sync_state ORDER BY provider, scope, subject').all();
    return rows as unknown as SyncStateRow[];
  }
}
