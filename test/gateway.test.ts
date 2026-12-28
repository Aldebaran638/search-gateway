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
    assert.equal(r.json.error, '搜索失败');
    assert.deepEqual(r.json.attempts[0].slice(0, 1), ['brave']);
    assert.equal(r.json.attempts[0][2], 400);
    assert.equal(exaCalled, false);
    const lastLog = harness400.service.logsView({ page: '1', pageSize: '5' }).rows[0];
    assert.equal(lastLog.ok, false);
    assert.equal(lastLog.error, '上游返回 400，已停止请求');
    const invalid = await harness400.call('/v1/search', { query: '   ' });
    assert.equal(invalid.status, 400);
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
    assert.equal(r.json.error, '搜索失败');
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
    assert.deepEqual(r.json.attempts, []);
  } finally {
    await empty.close();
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
      assert.deepEqual(res.json, {});
    }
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
