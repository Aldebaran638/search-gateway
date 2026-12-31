import assert from 'node:assert/strict';
import test from 'node:test';
import { keyFingerprint } from '../src/keys.ts';
import { jsonResponse, startGateway, waitFor } from './helpers.ts';

const NO_CACHE = { cacheSearchTtlSeconds: 0, cacheFetchTtlSeconds: 0 };

test('搜索多渠道多 Key：轮换、故障切换与冷却跳过', async () => {
  const braveKeys = ['brave-key-aaaaaa', 'brave-key-bbbbbb'];
  const exaKey = 'exa-key-cccccc';
  const harness = await startGateway({
    config: {
      channels: { brave: braveKeys, exa: [exaKey], tavily: [] },
      search_order: ['brave', 'exa', 'tavily'],
      settings: { ...NO_CACHE },
    },
    mock: (req, res) => {
      if (req.path === '/brave/web/search') {
        const token = req.headers['x-subscription-token'];
        if (token === braveKeys[0]) return jsonResponse(res, 401, {});
        if (token === braveKeys[1]) {
          return jsonResponse(res, 429, {}, { 'Retry-After': '120' });
        }
        return jsonResponse(res, 200, { web: { results: [] } });
      }
      if (req.path === '/exa/search') {
        assert.equal(req.headers['x-api-key'], exaKey);
        return jsonResponse(res, 200, {
          results: [{ title: 'Exa 结果', url: 'https://example.org/a', highlights: ['Exa 摘要'] }],
        });
      }
      jsonResponse(res, 404, {});
    },
  });
  try {
    const first = await harness.call('/v1/search', { query: 'fallback test' });
    assert.equal(first.status, 200);
    assert.equal(first.json.provider, 'exa');
    assert.deepEqual(first.json.results, [
      { title: 'Exa 结果', url: 'https://example.org/a', snippet: 'Exa 摘要' },
    ]);
    assert.deepEqual(
      first.json.attempts.map((a: unknown[]) => [a[0], a[2]]),
      [
        ['brave', 401],
        ['brave', 429],
        ['exa', 200],
      ],
    );
    assert.equal(first.json.attempts[0][1], keyFingerprint(braveKeys[0]));
    assert.equal(first.json.attempts[1][1], keyFingerprint(braveKeys[1]));

    const keys = harness.service.keysView('brave').providers[0].keys;
    const byId = new Map(keys.map((k: any) => [k.id, k]));
    assert.equal(byId.get(keyFingerprint(braveKeys[0])).status, 'auth');
    assert.equal(byId.get(keyFingerprint(braveKeys[1])).status, 'rate');
    assert.equal(byId.get(keyFingerprint(braveKeys[1])).available, false);
    assert.ok(byId.get(keyFingerprint(braveKeys[1])).cooldownRemainingSeconds > 60);

    const second = await harness.call('/v1/search', { query: 'second query' });
    assert.equal(second.status, 200);
    assert.equal(second.json.provider, 'exa');
    assert.deepEqual(
      second.json.attempts.map((a: unknown[]) => [a[0], a[2]]),
      [['exa', 200]],
    );
  } finally {
    await harness.close();
  }
});

test('搜索多渠道多 Key：成功时按最近最少使用轮换', async () => {
  const keys = ['brave-key-111111', 'brave-key-222222'];
  const seen: string[] = [];
  const harness = await startGateway({
    config: {
      channels: { brave: keys, exa: [], tavily: [] },
      search_order: ['brave'],
      settings: { ...NO_CACHE },
    },
    mock: (req, res) => {
      if (req.path === '/brave/web/search') {
        const token = String(req.headers['x-subscription-token']);
        seen.push(token);
        return jsonResponse(res, 200, {
          web: { results: [{ title: token, url: `https://example.org/${token}`, description: 'ok' }] },
        });
      }
      jsonResponse(res, 404, {});
    },
  });
  try {
    const r1 = await harness.call('/v1/search', { query: 'one' });
    const r2 = await harness.call('/v1/search', { query: 'two' });
    const r3 = await harness.call('/v1/search', { query: 'three' });
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    assert.equal(r3.status, 200);
    assert.deepEqual(seen, [keys[0], keys[1], keys[0]]);
    assert.equal(r1.json.results[0].title, keys[0]);
    assert.equal(r2.json.results[0].title, keys[1]);
  } finally {
    await harness.close();
  }
});

test('搜索错误处理：上游 400 返回 400，网络异常返回 503，未配置返回 503', async () => {
  let exaCalled = false;
  const harness400 = await startGateway({
    config: {
      channels: { brave: ['brave-key-aaaaaa'], exa: ['exa-key-bbbbbb'], tavily: [] },
      search_order: ['brave', 'exa'],
      settings: { ...NO_CACHE },
    },
    mock: (req, res) => {
      if (req.path === '/brave/web/search') return jsonResponse(res, 400, { error: 'bad' });
      exaCalled = true;
      return jsonResponse(res, 200, { results: [] });
    },
  });
  try {
    const r = await harness400.call('/v1/search', { query: 'bad request' });
    assert.equal(r.status, 400);
    assert.equal(r.json.error, '搜索请求被上游拒绝');
    assert.equal(r.json.code, 'upstream_rejected');
    assert.equal(r.json.retryable, false);
    assert.deepEqual(r.json.attempts[0].slice(0, 1), ['brave']);
    assert.equal(r.json.attempts[0][2], 400);
    assert.equal(exaCalled, false);
    const lastLog = harness400.service.logsView({ page: '1', pageSize: '5' }).rows[0];
    assert.equal(lastLog.ok, false);
    assert.equal(lastLog.error, '上游返回 400，已停止请求');
    const invalid = await harness400.call('/v1/search', { query: '   ' });
    assert.equal(invalid.status, 400);
    assert.equal(invalid.json.code, 'invalid_query');
    assert.equal(invalid.json.retryable, false);
  } finally {
    await harness400.close();
  }

  const harnessOutage = await startGateway({
    config: {
      channels: { brave: ['brave-key-aaaaaa'], exa: [], tavily: [] },
      search_order: ['brave'],
      settings: { ...NO_CACHE },
    },
    mock: (_req, res) => {
      res.destroy();
    },
  });
  try {
    const r = await harnessOutage.call('/v1/search', { query: 'network down' });
    assert.equal(r.status, 503);
    assert.match(r.json.error, /^搜索网络异常/);
    assert.equal(r.json.code, 'network');
    assert.equal(typeof r.json.networkReason, 'string');
    assert.notEqual(r.json.networkReason, 'other');
    assert.equal(r.json.retryable, true);
    assert.equal(r.json.attempts.length, 1);
    assert.equal(r.json.attempts[0][2], 0);
    const key = harnessOutage.service.keysView('brave').providers[0].keys[0];
    assert.equal(key.status, 'network');
  } finally {
    await harnessOutage.close();
  }

  const empty = await startGateway({
    config: {
      channels: { brave: [], exa: [], tavily: [] },
      settings: { ...NO_CACHE },
    },
  });
  try {
    const r = await empty.call('/v1/search', { query: 'no providers' });
    assert.equal(r.status, 503);
    assert.equal(r.json.error, '搜索服务未配置可用渠道');
    assert.equal(r.json.code, 'not_configured');
    assert.equal(r.json.retryable, false);
    assert.deepEqual(r.json.attempts, []);
  } finally {
    await empty.close();
  }
});

test('搜索限流：返回结构化错误、Retry-After 与可重试标记', async () => {
  const harness = await startGateway({
    config: {
      channels: { brave: ['brave-key-aaaaaa'], exa: [], tavily: [] },
      search_order: ['brave'],
      settings: { ...NO_CACHE },
    },
    mock: (req, res) => {
      if (req.path === '/brave/web/search') {
        return jsonResponse(res, 429, { error: 'rate limited' }, { 'Retry-After': '30' });
      }
      jsonResponse(res, 404, {});
    },
  });
  try {
    const r = await harness.call('/v1/search', { query: 'too many' });
    assert.equal(r.status, 429);
    assert.equal(r.json.error, '搜索服务请求过于频繁');
    assert.equal(r.json.code, 'rate_limited');
    assert.equal(r.json.retryable, true);
    assert.equal(r.json.retryAfterSeconds, 30);
    assert.equal(r.json.attempts[0][2], 429);
  } finally {
    await harness.close();
  }
});

test('搜索故障分类：上游暂不可用、超时、配置缺失与查询被拒均返回结构化错误与重试窗口', async () => {
  const upstream = await startGateway({
    config: {
      channels: { brave: ['brave-key-aaaaaa'], exa: [], tavily: [] },
      search_order: ['brave'],
      settings: { ...NO_CACHE },
    },
    mock: (_req, res) => jsonResponse(res, 503, { error: 'maintenance' }, { 'Retry-After': '120' }),
  });
  try {
    const r = await upstream.call('/v1/search', { query: 'maintenance' });
    assert.equal(r.status, 503);
    assert.equal(r.json.code, 'upstream_unavailable');
    assert.equal(r.json.retryable, true);
    assert.equal(r.json.retryAfterSeconds, 120);
    assert.equal(r.json.attempts[0][2], 503);
  } finally {
    await upstream.close();
  }

  const timeout = await startGateway({
    config: {
      channels: { brave: ['brave-key-aaaaaa'], exa: [], tavily: [] },
      search_order: ['brave'],
      settings: { ...NO_CACHE, timeoutMs: 1000 },
    },
    mock: () => {
      /* Keep the upstream response open until the gateway timeout fires. */
    },
  });
  try {
    const r = await timeout.call('/v1/search', { query: 'slow provider' });
    assert.equal(r.status, 504);
    assert.equal(r.json.code, 'timeout');
    assert.equal(r.json.retryable, true);
    assert.equal(r.json.retryAfterSeconds, 60);
    assert.equal(r.json.attempts[0][2], 0);
  } finally {
    await timeout.close();
  }
});

test('抓取：公开链接校验、空正文回退、Markdown 清洗、缓存、分页与关键词定位', async () => {
  const longText = [
    '# Public Title',
    '',
    '<script>alert("bad")</script>',
    '',
    'First line with Public keyword.',
    '',
    '',
    '',
    'Second line with Public keyword. ' + 'x'.repeat(60),
  ].join('\n');
  let upstreamCalls = 0;
  const lookup = async (hostname: string) =>
    hostname === 'private.example.com' ? ['192.168.1.2'] : ['93.184.216.34'];
  const harness = await startGateway({
    config: {
      channels: { brave: [], exa: ['exa-key-cccccc'], tavily: ['tavily-key-111111'] },
      fetch_order: ['tavily', 'exa'],
      settings: { cacheSearchTtlSeconds: 0, cacheFetchTtlSeconds: 1800 },
    },
    lookup,
    mock: (req, res) => {
      if (req.path === '/tavily/extract') {
        upstreamCalls++;
        return jsonResponse(res, 200, { results: [] });
      }
      if (req.path === '/exa/contents') {
        upstreamCalls++;
        assert.equal(req.headers['x-api-key'], 'exa-key-cccccc');
        return jsonResponse(res, 200, {
          results: [{ url: 'https://example.org/doc', title: 'Public', text: longText }],
        });
      }
      jsonResponse(res, 404, {});
    },
  });
  try {
    for (const rejected of [
      'http://localhost',
      'https://user:pass@example.org',
      'https://example.org/?token=x',
      'http://127.0.0.1',
      'http://[::1]',
      'file:///tmp/doc',
      'https://private.example.com/doc',
    ]) {
      const res = await harness.call('/v1/fetch', { url: rejected });
      assert.equal(res.status, 400, rejected);
      assert.equal(res.json.code, 'blocked_url', rejected);
      assert.equal(res.json.retryable, false, rejected);
      assert.equal(typeof res.json.error, 'string', rejected);
      assert.deepEqual(res.json.attempts, [], rejected);
    }
    const queryBlocked = await harness.call('/v1/fetch', { url: 'https://example.org/?ref=abc' });
    assert.equal(queryBlocked.status, 400);
    assert.equal(queryBlocked.json.error, '不允许的查询参数：ref');
    assert.equal(queryBlocked.json.code, 'blocked_url');
    assert.equal(upstreamCalls, 0);

    const first = await harness.call('/v1/fetch', { url: 'https://example.org/doc' });
    assert.equal(first.status, 200);
    assert.equal(first.json.markdown.includes('<script'), false);
    assert.equal(first.json.markdown.startsWith('# Public Title\n\nFirst line'), true);
    assert.equal(/\n{3,}/.test(first.json.markdown), false);
    assert.equal((first.json.markdown.match(/Public keyword/g) ?? []).length, 2);
    assert.deepEqual(
      first.json.attempts.map((a: unknown[]) => [a[0], a[2]]),
      [
        ['tavily', 200],
        ['exa', 200],
      ],
    );
    assert.equal(upstreamCalls, 2);

    const second = await harness.call('/v1/fetch', { url: 'https://example.org/doc' });
    assert.equal(second.status, 200);
    assert.equal(second.json.attempts.length, 0);
    assert.equal(upstreamCalls, 2);
    const logs = await harness.call('/admin/api/logs', { page: 1, pageSize: 5, op: 'fetch' });
    assert.equal(logs.json.rows[0].cached, true);
    assert.equal(logs.json.rows[0].op, 'fetch');
    assert.equal(logs.json.rows[0].target, 'https://example.org/doc');

    const paged = await harness.call('/v1/fetch', {
      url: 'https://example.org/doc',
      page: 2,
      page_size: 12,
      keyword: 'keyword',
    });
    assert.equal(paged.status, 200);
    assert.equal(paged.json.markdown.length, 12);
    assert.equal(paged.json.page.page, 2);
    assert.equal(paged.json.page.pageSize, 12);
    assert.equal(paged.json.page.totalChars, first.json.markdown.length);
    assert.equal(paged.json.page.totalPages, Math.ceil(first.json.markdown.length / 12));
    assert.equal(paged.json.matches.length, 2);
    assert.equal(paged.json.matches[0].line, 3);
    assert.equal(paged.json.matches[1].line, 5);
    assert.ok(paged.json.matches[0].snippet.includes('keyword'));
    const badPage = await harness.call('/v1/fetch', { url: 'https://example.org/doc', page: 0 });
    assert.equal(badPage.status, 400);
  } finally {
    await harness.close();
  }
});

test('抓取降级：导航壳/空正文走直连 HTML，直连失败保留结构化空正文错误', async () => {
  const articleHtml = `<!doctype html><html><head><title>Help article</title></head><body>
  <nav><a href="/">Home</a><a href="/support">Support</a></nav>
  <main><article><h1>Steam FAQ answer</h1>
  <p>Open the library, select the game, and choose Install to start the download process.</p>
  <p>If the download is interrupted, verify local files and then resume the installation from the same menu.</p>
  <p>You can also read the troubleshooting section for network and storage requirements.</p>
  </article></main>
  <footer><a href="/privacy">Privacy</a></footer></body></html>`;
  const directUrls: string[] = [];
  const harness = await startGateway({
    config: {
      channels: { brave: [], exa: ['exa-key-cccccc'], tavily: [] },
      fetch_order: ['exa'],
      settings: { ...NO_CACHE },
    },
    htmlFetch: async (url) => {
      directUrls.push(url);
      if (url.includes('emptyfail')) throw new Error('direct blocked');
      return articleHtml;
    },
    mock: (req, res) => {
      if (req.path !== '/exa/contents') return jsonResponse(res, 404, {});
      const body = req.json as { urls?: string[] } | null;
      const url = body?.urls?.[0] ?? '';
      if (url.includes('/empty')) {
        return jsonResponse(res, 200, { results: [] });
      }
      return jsonResponse(res, 200, {
        results: [{ url, title: 'Help', text: 'Home\nSign in\nPrivacy\nTerms\nSupport' }],
      });
    },
  });
  try {
    const empty = await harness.call('/v1/fetch', { url: 'https://example.org/empty' });
    assert.equal(empty.status, 200);
    assert.equal(empty.json.markdown.includes('Steam FAQ answer'), true);
    assert.deepEqual(
      empty.json.attempts.map((a: unknown[]) => [a[0], a[2]]),
      [
        ['exa', 200],
        ['direct', 200],
      ],
    );

    const shell = await harness.call('/v1/fetch', { url: 'https://example.org/faq?lang=schinese' });
    assert.equal(shell.status, 200);
    assert.equal(shell.json.markdown.includes('Steam FAQ answer'), true);
    assert.equal(shell.json.markdown.includes('Sign in'), false);
    assert.deepEqual(
      shell.json.attempts.map((a: unknown[]) => [a[0], a[2]]),
      [
        ['exa', 200],
        ['direct', 200],
      ],
    );
    const logs = await harness.call('/admin/api/logs', { page: 1, pageSize: 5, op: 'fetch' });
    assert.equal(logs.json.rows[0].provider, 'direct');

    const failed = await harness.call('/v1/fetch', { url: 'https://example.org/emptyfail' });
    assert.equal(failed.status, 503);
    assert.equal(failed.json.error, '未提取到网页正文');
    assert.equal(failed.json.code, 'empty_content');
    assert.equal(failed.json.retryable, false);
    assert.equal(directUrls.includes('https://example.org/faq?lang=schinese'), true);
  } finally {
    await harness.close();
  }
});

test('抓取顺序与搜索顺序独立配置', async () => {
  const paths: string[] = [];
  const harness = await startGateway({
    config: {
      channels: { brave: ['brave-key-aaaaaa'], exa: ['exa-key-cccccc'], tavily: ['tavily-key-111111'] },
      search_order: ['tavily', 'brave', 'exa'],
      fetch_order: ['exa', 'tavily'],
      settings: { ...NO_CACHE },
    },
    mock: (req, res) => {
      paths.push(req.path);
      if (req.path === '/tavily/search') {
        return jsonResponse(res, 200, { results: [{ title: 'T', url: 'https://example.org/t', content: 't' }] });
      }
      if (req.path === '/exa/contents') {
        return jsonResponse(res, 200, { results: [{ url: 'https://example.org/f', text: '# Exa doc' }] });
      }
      if (req.path === '/tavily/usage') {
        return jsonResponse(res, 200, { account: { plan_limit: 10, plan_usage: 1 }, key: { limit: 5, usage: 1 } });
      }
      jsonResponse(res, 404, {});
    },
  });
  try {
    const search = await harness.call('/v1/search', { query: 'order' });
    assert.equal(search.status, 200);
    assert.equal(search.json.provider, 'tavily');
    const fetched = await harness.call('/v1/fetch', { url: 'https://example.org/f' });
    assert.equal(fetched.status, 200);
    assert.equal(fetched.json.markdown, '# Exa doc');
    assert.deepEqual(
      paths.filter((p) => p !== '/tavily/usage'),
      ['/tavily/search', '/exa/contents'],
    );
    await waitFor(async () => {
      const usage = harness.service.quotasView();
      return usage.syncStates.some((s: any) => s.provider === 'tavily');
    });
  } finally {
    await harness.close();
  }
});

test('插件 invoke 适配器鉴权并保留搜索/抓取状态码', async () => {
  const harness = await startGateway({ config: { channels: { brave: [], exa: [], tavily: [] } } });
  try {
    const health = await fetch(`${harness.baseUrl}/healthz`);
    assert.equal(health.status, 200);
    const unauthorized = await harness.call('/invoke', { tool: 'web_search', input: { query: 'x' } }, 'wrong-token');
    assert.equal(unauthorized.status, 401);
    const invalid = await harness.call('/invoke', { tool: 'unknown', input: {} });
    assert.equal(invalid.status, 404);
    const settings = await harness.call('/invoke', { tool: 'reading_settings', input: { op: 'save', settings: { enabled: true, model: 'local/example', auto: true, threshold: 1000 } } });
    assert.equal(settings.status, 200);
    assert.deepEqual(settings.json.body, { enabled: true, model: 'local/example', auto: true, threshold: 1000 });
    const loaded = await harness.call('/invoke', { tool: 'reading_settings', input: { op: 'get' } });
    assert.deepEqual(loaded.json.body, settings.json.body);
  } finally {
    await harness.close();
  }
});
