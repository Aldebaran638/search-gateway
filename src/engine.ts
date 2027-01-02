import { AsyncLocalStorage } from 'node:async_hooks';
import { createGateway, GatewayError, ProviderError } from 'search2ai/core';
import type { Cache, CrawlResponse, ProviderWarning, SearchResponse } from 'search2ai/core';
import type { GatewayConfig } from './config.ts';
import type { AttemptRecord, GatewayDb } from './db.ts';
import { fetchPublicHtml } from './direct-fetch.ts';
import { assessMarkdown, extractHtmlDocument } from './document.ts';
import { directFailure, classifyProviderFailure, failureStatus, publicFailureBody, type FailureCode, type FailureInfo } from './failure.ts';
import { parseRetryAfterSeconds, type KeyManager } from './keys.ts';
import { cleanMarkdown, findKeywordMatches, paginateMarkdown, type KeywordMatch, type PageInfo } from './markdown.ts';
import {
  applyProviderAuth,
  listProviderDefinitions,
  matchProviderByUrl,
  providerDefinition,
} from './providers.ts';
import type { QuotaSyncer } from './quota.ts';
import { assertPublicUrl, defaultDnsLookup, PublicUrlError, type DnsLookup } from './security.ts';

interface RequestContext {
  attempts: AttemptRecord[];
  op: 'search' | 'fetch';
  controller: AbortController;
  stoppedBy400: boolean;
  retryAfterSeconds?: number;
}

export type HtmlFetch = (url: string, signal?: AbortSignal) => Promise<string>;

class SqliteCache implements Cache {
  private readonly db: GatewayDb;
  private readonly getConfig: () => GatewayConfig;
  private readonly now: () => number;

  constructor(db: GatewayDb, getConfig: () => GatewayConfig, now: () => number) {
    this.db = db;
    this.getConfig = getConfig;
    this.now = now;
  }

  async get(key: string): Promise<string | null> {
    return this.db.cacheGet(key, this.now());
  }

  async set(key: string, value: string, _ttlSeconds: number): Promise<void> {
    const settings = this.getConfig().settings;
    const ttl = key.startsWith('crawl:') ? settings.cacheFetchTtlSeconds : settings.cacheSearchTtlSeconds;
    if (ttl <= 0) return;
    this.db.cacheSet(key, value, ttl, this.now());
  }
}

export interface ExecMeta {
  status: number;
  ok: boolean;
  error: string | null;
  attempts: AttemptRecord[];
  logId: number | null;
  durationMs: number;
  provider: string | null;
  cached: boolean;
  warnings: ProviderWarning[];
}

export interface ExecResult {
  status: number;
  body: Record<string, unknown>;
  meta: ExecMeta;
}

export interface FetchOptions {
  directOnly?: boolean;
  signal?: AbortSignal;
  page?: number;
  pageSize?: number;
  keyword?: string;
}

export interface FetchMeta extends ExecMeta {
  pageInfo?: PageInfo;
  matches?: KeywordMatch[];
  keyword?: string;
  resultCount: number | null;
}

export interface GatewayEngineOptions {
  db: GatewayDb;
  getConfig: () => GatewayConfig;
  keys: KeyManager;
  quota: QuotaSyncer;
  fetchImpl?: typeof fetch;
  htmlFetch?: HtmlFetch;
  lookup?: DnsLookup;
  now?: () => number;
}

function tuples(attempts: AttemptRecord[]): [string, string | null, number][] {
  return attempts.map((a) => [a.provider, a.keyId, a.status]);
}

function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current && typeof current === 'object'; depth++) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string' && code) {
      return message.includes(code) ? message : `${message} (${code})`;
    }
    current = (current as { cause?: unknown }).cause;
  }
  return message;
}

function providerEnabled(config: GatewayConfig, name: string, op: 'search' | 'fetch'): boolean {
  const disabled = op === 'search' ? config.disabled_search : config.disabled_fetch;
  return !disabled.includes(name);
}

export class GatewayEngine {
  private readonly db: GatewayDb;
  private readonly getConfig: () => GatewayConfig;
  private readonly keys: KeyManager;
  private readonly quota: QuotaSyncer;
  private readonly baseFetch: typeof fetch;
  private readonly htmlFetch: HtmlFetch;
  private readonly lookup: DnsLookup;
  private readonly now: () => number;
  private readonly requestContext = new AsyncLocalStorage<RequestContext>();
  private gateway: ReturnType<typeof createGateway>;

  constructor(options: GatewayEngineOptions) {
    this.db = options.db;
    this.getConfig = options.getConfig;
    this.keys = options.keys;
    this.quota = options.quota;
    this.baseFetch = options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
    this.lookup = options.lookup ?? defaultDnsLookup;
    this.htmlFetch =
      options.htmlFetch ??
      ((url, signal) =>
        fetchPublicHtml(url, this.lookup, { timeoutMs: this.getConfig().settings.timeoutMs, signal }).then((result) => result.html));
    this.now = options.now ?? Date.now;
    this.gateway = this.buildGateway();
  }

  rebuild(): void {
    this.gateway = this.buildGateway();
  }

  providers(): { name: string; capabilities: string[] }[] {
    return this.gateway.providers();
  }

  private buildGateway(): ReturnType<typeof createGateway> {
    const config = this.getConfig();
    const sdkProviders: Record<string, unknown> = {};
    for (const def of listProviderDefinitions()) {
      const keys = config.channels[def.name] ?? [];
      if (!keys.length) continue;
      sdkProviders[def.sdkName] = def.sdkOptions('placeholder-key', config);
    }
    const searchChain = config.search_order.filter((name) => {
      const def = providerDefinition(name);
      return (
        !!def &&
        def.capabilities.search &&
        (config.channels[name]?.length ?? 0) > 0 &&
        providerEnabled(config, name, 'search')
      );
    });
    const fetchChain = config.fetch_order.filter((name) => {
      const def = providerDefinition(name);
      return (
        !!def &&
        def.capabilities.fetch &&
        (config.channels[name]?.length ?? 0) > 0 &&
        providerEnabled(config, name, 'fetch')
      );
    });
    const settings = config.settings;
    const cacheTtl = Math.max(settings.cacheSearchTtlSeconds, settings.cacheFetchTtlSeconds);
    const cache = new SqliteCache(this.db, this.getConfig, this.now);
    return createGateway({
      providers: sdkProviders as never,
      chains: { search: searchChain, crawl: fetchChain },
      maxResults: settings.maxResults,
      timeoutMs: settings.timeoutMs,
      fallbackOnEmpty: true,
      cacheTtlSeconds: cacheTtl > 0 ? Math.max(1, Math.min(cacheTtl, 86400 * 30)) : 0,
      cache,
      fetch: this.upstreamFetch,
    });
  }

  private upstreamFetch: typeof fetch = async (input, init) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const config = this.getConfig();
    const def = matchProviderByUrl(url, config);
    if (!def) {
      throw new ProviderError('gateway', 'unsupported', `未知上游地址：${new URL(url).host}`);
    }
    const ctx = this.requestContext.getStore();
    const settings = config.settings;
    const candidates = this.keys.candidates(def.name, config);
    if (!candidates.length) {
      const configured = config.channels[def.name] ?? [];
      if (!configured.length) {
        throw new ProviderError(def.name, 'not_configured', `${def.name}: 未配置密钥`);
      }
      throw new ProviderError(def.name, 'rate_limit', `${def.name}: 所有密钥均在冷却中`);
    }
    let lastResponse: Response | null = null;
    let lastError: unknown = null;
    for (let i = 0; i < candidates.length; i++) {
      const candidate = candidates[i];
      this.keys.markUsed(def.name, candidate.keyId);
      const headers = new Headers(init?.headers ?? undefined);
      applyProviderAuth(headers, def, candidate.key);
      const started = this.now();
      let response: Response;
      try {
        response = await this.baseFetch(url, {
          ...init,
          headers,
          redirect: 'error',
        });
      } catch (error) {
        const durationMs = Math.max(0, this.now() - started);
        this.keys.recordNetworkError(def.name, candidate.keyId, error, settings);
        ctx?.attempts.push({
          provider: def.name,
          keyId: candidate.keyId,
          status: 0,
          durationMs,
          error: errorMessage(error).slice(0, 200),
        });
        lastError = error;
        if (init?.signal?.aborted) break;
        continue;
      }
      const durationMs = Math.max(0, this.now() - started);
      const status = response.status;
      this.keys.recordResponse(def.name, candidate.keyId, status, response.headers, settings);
      if (ctx && (status === 429 || status >= 500) && response.headers.has('retry-after')) {
        const retryAfter = parseRetryAfterSeconds(response.headers.get('retry-after'), this.now());
        if (retryAfter !== undefined) {
          ctx.retryAfterSeconds = Math.max(ctx.retryAfterSeconds ?? 0, retryAfter);
        }
      }
      ctx?.attempts.push({
        provider: def.name,
        keyId: candidate.keyId,
        status,
        durationMs,
        ...(status >= 300 ? { error: `HTTP ${status}` } : {}),
      });
      if (response.ok) {
        if (def.quotaSync === 'tavily' || def.quotaSync === 'exa-team') this.quota.trigger(def.name);
        return response;
      }
      const retryable =
        status === 401 ||
        status === 403 ||
        status === 402 ||
        status === 432 ||
        status === 429 ||
        status === 408 ||
        status >= 500;
      lastResponse = response;
      if (!retryable) {
        if (status === 400 && ctx?.op === 'search') {
          ctx.stoppedBy400 = true;
          ctx.controller.abort();
        }
        return response;
      }
      if (i < candidates.length - 1) {
        await response.body?.cancel().catch(() => undefined);
        continue;
      }
      return response;
    }
    if (lastResponse) return lastResponse;
    if (lastError) throw lastError;
    throw new ProviderError(def.name, 'rate_limit', `${def.name}: 暂无可用密钥`);
  };

  private log(entry: {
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
    retentionDays: number;
  }): number {
    const id = this.db.insertLog({
      ts: entry.ts,
      op: entry.op,
      target: entry.target,
      status: entry.status,
      ok: entry.ok,
      durationMs: entry.durationMs,
      provider: entry.provider,
      cached: entry.cached,
      resultCount: entry.resultCount,
      error: entry.error,
      attempts: entry.attempts,
    });
    const cutoff = this.now() - entry.retentionDays * 86400 * 1000;
    try {
      this.db.pruneLogs(cutoff);
    } catch {
      /* 清理失败不影响请求 */
    }
    return id;
  }

  async executeSearch(queryInput: unknown): Promise<ExecResult> {
    const started = this.now();
    const invalidQuery = (message: string): ExecResult => {
      const failure: FailureInfo = { code: 'invalid_query', message, retryable: false };
      return {
        status: 400,
        body: publicFailureBody(failure, []),
        meta: {
          status: 400,
          ok: false,
          error: message,
          attempts: [],
          logId: null,
          durationMs: 0,
          provider: null,
          cached: false,
          warnings: [],
        },
      };
    };
    if (typeof queryInput !== 'string') return invalidQuery('查询词无效');
    const query = queryInput.trim();
    if (!query || query.length > 1000) return invalidQuery('查询词长度需在 1–1000 字之间');
    const controller = new AbortController();
    const context: RequestContext = {
      attempts: [],
      op: 'search',
      controller,
      stoppedBy400: false,
    };
    let response: SearchResponse | null = null;
    let error: unknown = null;
    let warnings: ProviderWarning[] = [];
    try {
      response = await this.requestContext.run(context, () =>
        this.gateway.search({ query }, { signal: controller.signal }),
      );
      warnings = response.warnings ?? [];
    } catch (caught) {
      error = caught;
      if (caught instanceof GatewayError) warnings = caught.warnings;
    }
    const durationMs = Math.max(0, this.now() - started);
    const config = this.getConfig();
    if (response) {
      const results = (response.results ?? []).map((row) => ({
        title: typeof row.title === 'string' ? row.title : String(row.title ?? ''),
        url: typeof row.url === 'string' ? row.url : String(row.url ?? ''),
        snippet: (typeof row.snippet === 'string' ? row.snippet : String(row.snippet ?? '')).slice(0, 1200),
      }));
      const cached = response.cached === true;
      const provider = response.provider || null;
      const status = 200;
      const logId = this.log({
        ts: this.now(),
        op: 'search',
        target: query,
        status,
        ok: true,
        durationMs,
        provider,
        cached,
        resultCount: results.length,
        error: null,
        attempts: context.attempts,
        retentionDays: config.settings.logRetentionDays,
      });
      return {
        status,
        body: { provider: response.provider, results, attempts: tuples(context.attempts) },
        meta: {
          status,
          ok: true,
          error: null,
          attempts: context.attempts,
          logId,
          durationMs,
          provider,
          cached,
          warnings,
        },
      };
    }
    const failure = classifyProviderFailure({
      op: 'search',
      error,
      warnings,
      attempts: context.attempts,
      retryAfterSeconds: context.retryAfterSeconds,
      defaultRateSeconds: config.settings.cooldownRateSeconds,
      defaultTimeoutSeconds: config.settings.cooldownNetworkSeconds,
      stoppedBy400: context.stoppedBy400,
    });
    const status = failureStatus(failure.code);
    const detail = context.stoppedBy400 ? '上游返回 400，已停止请求' : errorMessage(error ?? '无可用搜索渠道');
    const provider = context.attempts.length ? context.attempts[context.attempts.length - 1].provider : null;
    const logId = this.log({
      ts: this.now(),
      op: 'search',
      target: query,
      status,
      ok: false,
      durationMs,
      provider,
      cached: false,
      resultCount: null,
      error: detail,
      attempts: context.attempts,
      retentionDays: config.settings.logRetentionDays,
    });
    return {
      status,
      body: publicFailureBody(failure, tuples(context.attempts)),
      meta: {
        status,
        ok: false,
        error: detail,
        attempts: context.attempts,
        logId,
        durationMs,
        provider,
        cached: false,
        warnings,
      },
    };
  }

  async executeFetch(urlInput: unknown, options: FetchOptions = {}): Promise<FetchMeta & { body: Record<string, unknown> }> {
    const started = this.now();
    const config = this.getConfig();
    const invalid = (code: FailureCode, message: string): FetchMeta & { body: Record<string, unknown> } => {
      const failure: FailureInfo = { code, message, retryable: false };
      return {
        status: failureStatus(code),
        ok: false,
        error: message,
        attempts: [],
        logId: null,
        durationMs: Math.max(0, this.now() - started),
        provider: null,
        cached: false,
        warnings: [],
        resultCount: null,
        body: publicFailureBody(failure, []),
      };
    };
    if (
      options.page !== undefined &&
      (!Number.isInteger(options.page) || options.page < 1)
    ) {
      return invalid('invalid_request', '页码无效');
    }
    if (
      options.pageSize !== undefined &&
      (!Number.isInteger(options.pageSize) || options.pageSize < 1 || options.pageSize > 500000)
    ) {
      return invalid('invalid_request', '分页大小无效');
    }
    if (
      options.keyword !== undefined &&
      (typeof options.keyword !== 'string' || options.keyword.length < 1 || options.keyword.length > 100)
    ) {
      return invalid('invalid_request', '关键词长度需在 1–100 字之间');
    }
    let url: string;
    try {
      // Document anchors are local navigation, never part of a public HTTP request. Keep hash routes blocked.
      const targetUrl = typeof urlInput === 'string' && urlInput.length <= 4096 ? urlInput.replace(/#[a-zA-Z][a-zA-Z0-9_-]{0,127}$/, '') : urlInput;
      url = await assertPublicUrl(targetUrl, this.lookup);
    } catch (caught) {
      const message = caught instanceof PublicUrlError ? caught.message : '公开网页校验失败';
      return invalid('blocked_url', message);
    }
    const controller = new AbortController();
    const context: RequestContext = {
      attempts: [],
      op: 'fetch',
      controller,
      stoppedBy400: false,
    };
    let response: CrawlResponse | null = null;
    let error: unknown = null;
    let warnings: ProviderWarning[] = [];
    if (!options.directOnly) {
      try {
        response = await this.requestContext.run(context, () =>
          this.gateway.crawl({ url }, { signal: controller.signal }),
        );
        warnings = response.warnings ?? [];
      } catch (caught) {
        error = caught;
        if (caught instanceof GatewayError) warnings = caught.warnings;
      }
    }
    const target = url.split('?')[0];
    const upstreamAttempts = context.attempts.slice();
    let markdown = response ? cleanMarkdown(response.content ?? '', config.settings.maxMarkdownChars) : '';
    let provider = response?.provider || null;
    let cached = response?.cached === true;
    let directError: FailureInfo | undefined;
    if (!markdown || assessMarkdown(markdown).shell) {
      const begin = this.now();
      const key = `direct:${config.settings.maxMarkdownChars}:${url}`;
      const ttl = config.settings.cacheFetchTtlSeconds;
      let direct = ttl > 0 ? this.db.cacheGet(key, begin) : null;
      const hit = !!direct;
      if (!direct) {
        try {
          const html = await this.htmlFetch(url, options.signal ?? controller.signal);
          const extracted = extractHtmlDocument(html, url);
          if (extracted) direct = cleanMarkdown(extracted.markdown, config.settings.maxMarkdownChars);
          if (!direct || (assessMarkdown(direct).shell && !direct.split('\n').some(line => line.length >= 80 && !line.includes('](')))) {
            directError = {code:'empty_content',message:'仅获得导航或短文本，建议浏览器读取',retryable:false};
          } else if (ttl > 0) this.db.cacheSet(key, direct, ttl, this.now());
        } catch (caught) {
          directError = caught instanceof PublicUrlError ? {code:'blocked_url',message:'地址被拒绝',retryable:false} : directFailure(errorMessage(caught));
        }
      }
      if (direct && (!markdown || assessMarkdown(direct).score > assessMarkdown(markdown).score)) {
        markdown = direct;
        provider = 'direct';
        cached = hit;
      }
      if (provider === 'direct' || options.directOnly) {
        context.attempts.push({ provider: 'direct', keyId: null, status: directError ? failureStatus(directError.code) : 200, durationMs: this.now()-begin });
      }
    }
    const durationMs = Math.max(0, this.now() - started);
    if (options.directOnly && directError) markdown = '';
    if (markdown) {
      const body: Record<string, unknown> = {};
      let pageInfo: PageInfo | undefined;
      if (options.page !== undefined || options.pageSize !== undefined) {
        const pageSize = options.pageSize ?? config.settings.fetchPageSize;
        const paged = paginateMarkdown(markdown, options.page ?? 1, pageSize);
        body.markdown = paged.markdown;
        body.page = paged.pageInfo;
        pageInfo = paged.pageInfo;
      } else {
        body.markdown = markdown;
      }
      let matches: KeywordMatch[] | undefined;
      if (options.keyword !== undefined) {
        matches = findKeywordMatches(markdown, options.keyword, 100);
        body.matches = matches;
        body.keyword = options.keyword;
      }
      body.attempts = tuples(context.attempts);
      const logId = this.log({
        ts: this.now(),
        op: 'fetch',
        target,
        status: 200,
        ok: true,
        durationMs,
        provider,
        cached,
        resultCount: markdown.length,
        error: null,
        attempts: context.attempts,
        retentionDays: config.settings.logRetentionDays,
      });
      return {
        status: 200,
        ok: true,
        error: null,
        attempts: context.attempts,
        logId,
        durationMs,
        provider,
        cached,
        warnings,
        pageInfo,
        matches,
        keyword: options.keyword,
        resultCount: markdown.length,
        body,
      };
    }
    const failure: FailureInfo = directError && !response && !upstreamAttempts.length ? directError : response
      ? { code: 'empty_content', message: '未提取到网页正文', retryable: false }
      : classifyProviderFailure({
          op: 'fetch',
          error,
          warnings,
          attempts: upstreamAttempts,
          retryAfterSeconds: context.retryAfterSeconds,
          defaultRateSeconds: config.settings.cooldownRateSeconds,
          defaultTimeoutSeconds: config.settings.cooldownNetworkSeconds,
        });
    const status = failureStatus(failure.code);
    const detail = failure.message;
    const lastProvider = context.attempts.length ? context.attempts[context.attempts.length - 1].provider : null;
    const logId = this.log({
      ts: this.now(),
      op: 'fetch',
      target,
      status,
      ok: false,
      durationMs,
      provider: lastProvider,
      cached: false,
      resultCount: null,
      error: detail,
      attempts: context.attempts,
      retentionDays: config.settings.logRetentionDays,
    });
    return {
      status,
      ok: false,
      error: detail,
      attempts: context.attempts,
      logId,
      durationMs,
      provider: lastProvider,
      cached: false,
      warnings,
      resultCount: null,
      body: publicFailureBody(failure, tuples(context.attempts)),
    };
  }
}

