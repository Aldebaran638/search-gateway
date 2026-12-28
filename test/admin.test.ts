import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { keyFingerprint } from '../src/keys.ts';
import { jsonResponse, startGateway, waitFor } from './helpers.ts';

test('额度同步：官方余额分类、共享额度去重、本地估算与调用后更新', async () => {
  const keys = {
    brave: ['brave-key-aaaaaa'],
    exa: ['exa-key-bbbbbb', 'exa-key-cccccc'],
    tavily: ['tavily-key-dddddd', 'tavily-key-eeeeee'],
  };
  const exaService = 'exa-service-key-123456';
  let usageCalls = 0;
  let searchCalls = 0;
  const harness = await startGateway({
    config: {
      channels: keys,
      exa_service: exaService,
      search_order: ['tavily', 'exa', 'brave'],
      fetch_order: ['tavily', 'exa'],
      settings: { cacheSearchTtlSeconds: 0, cacheFetchTtlSeconds: 0 },
    },
    mock: (req, res) => {
      if (req.path === '/tavily/usage') {
        usageCalls++;
        const auth = String(req.headers.authorization);
        const key = auth.replace(/^Bearer\s+/, '');
        const keyUsage = key === keys.tavily[1] ? 5 : 1;
        return jsonResponse(res, 200, {
          account: { plan_limit: 100, plan_usage: usageCalls > 2 ? 11 : 10 },
          key: { limit: 5, usage: keyUsage },
        });
      }
      if (req.path === '/tavily/search') {
        searchCalls++;
        return jsonResponse(res, 200, {
          results: [{ title: 'Tavily 结果', url: 'https://example.org/t', content: '摘要' }],
        });
      }
      if (req.path === '/exa/search') {
        return jsonResponse(res, 200, {
          results: [{ title: 'Exa 结果', url: 'https://example.org/e', highlights: ['Exa 摘要'] }],
        });
      }
      if (req.path === '/brave/web/search') {
        return jsonResponse(res, 200, {
          web: { results: [{ title: 'Brave 结果', url: 'https://example.org/b', description: 'Brave 摘要' }] },
        });
      }
      if (req.path === '/exa-admin/team-management/credits') {
        assert.equal(req.headers['x-api-key'], exaService);
        return jsonResponse(res, 200, { credits_usd: 42.5 });
      }
      jsonResponse(res, 404, {});
    },
  });
  try {
    const refreshed = await harness.call('/admin/api/refresh', {});
    assert.equal(refreshed.status, 200);
    const data = refreshed.json;
    const tavily = data.providers.find((p: any) => p.name === 'tavily');
    assert.equal(tavily.official.known, true);
    assert.equal(tavily.official.unknown, false);
    const planItems = tavily.official.items.filter((i: any) => i.metric === 'plan');
    assert.equal(planItems.length, 1);
    assert.equal(planItems[0].shared, true);
    assert.equal(planItems[0].sharedBy, 2);
    assert.equal(planItems[0].limit, 100);
    assert.equal(planItems[0].used, 10);
    assert.equal(planItems[0].balance, 90);
    assert.equal(planItems[0].label, '套餐剩余 90 / 100');
    const keyItems = tavily.official.items.filter((i: any) => i.metric === 'key_limit');
    assert.equal(keyItems.length, 2);
    assert.equal(keyItems.find((i: any) => i.keyId === keyFingerprint(keys.tavily[1])).balance, 0);
    assert.equal(keyItems.find((i: any) => i.keyId === keyFingerprint(keys.tavily[0])).balance, 4);

    const exa = data.providers.find((p: any) => p.name === 'exa');
    assert.equal(exa.official.known, true);
    assert.equal(exa.official.items.length, 1);
    assert.equal(exa.official.items[0].metric, 'team_credits');
    assert.equal(exa.official.items[0].shared, true);
    assert.equal(exa.official.items[0].balance, 42.5);
    assert.equal(exa.official.items[0].label, '团队余额 $42.5');

    const brave = data.providers.find((p: any) => p.name === 'brave');
    assert.equal(brave.official.known, false);
    assert.equal(brave.official.unknown, true);
    assert.equal(brave.official.items.length, 0);
    assert.equal(brave.local.kind, 'local');

    assert.equal(usageCalls, 2);
    const tavilyKeys = harness.service.keysView('tavily').providers[0].keys;
    const exhausted = tavilyKeys.find((k: any) => k.id === keyFingerprint(keys.tavily[1]))!;
    assert.equal(exhausted.status, 'quota');
    assert.equal(exhausted.available, false);
    assert.ok(exhausted.cooldownRemainingSeconds > 60);
    const healthy = tavilyKeys.find((k: any) => k.id === keyFingerprint(keys.tavily[0]))!;
    assert.equal(healthy.status, 'ok');

    const search = await harness.call('/v1/search', { query: 'quota update' });
    assert.equal(search.status, 200);
    assert.equal(search.json.provider, 'tavily');
    assert.equal(searchCalls, 1);
    await waitFor(() => usageCalls >= 4 && !!harness.service.quotasView().providers
      .find((p: any) => p.name === 'tavily')
      ?.official.items.some((i: any) => i.metric === 'plan' && i.used === 11));
    const after = harness.service.quotasView();
    const tavilyAfter = after.providers.find((p: any) => p.name === 'tavily')!;
    assert.equal(tavilyAfter.official.items.find((i: any) => i.metric === 'plan')!.label, '套餐剩余 89 / 100');
    assert.equal(tavilyAfter.local.today.calls, 1);
    assert.equal(tavilyAfter.local.today.successes, 1);
    const localKey = tavilyAfter.local.keys.find((k: any) => k.id === keyFingerprint(keys.tavily[0]))!;
    assert.equal(localKey.today.calls, 1);

    const serialized = JSON.stringify([
      data,
      harness.service.keysView(),
      harness.service.overview(),
      harness.service.usageView(),
      harness.service.settingsView(),
      harness.service.logsView({}),
    ]);
    for (const secret of [
      ...keys.brave,
      ...keys.exa,
      ...keys.tavily,
      exaService,
      harness.token,
    ]) {
      assert.equal(serialized.includes(secret), false, `响应泄露密钥 ${secret.slice(0, 5)}…`);
    }
  } finally {
    await harness.close();
  }
});

test('额度未知：未配置 Exa 团队密钥时不显示官方余额', async () => {
  const harness = await startGateway({
    config: {
      channels: { brave: ['brave-key-aaaaaa'], exa: ['exa-key-bbbbbb'], tavily: [] },
      settings: { cacheSearchTtlSeconds: 0, cacheFetchTtlSeconds: 0 },
    },
  });
  try {
    const view = harness.service.quotasView();
    for (const name of ['brave', 'exa']) {
      const provider = view.providers.find((p: any) => p.name === name)!;
      assert.equal(provider.official.known, false);
      assert.equal(provider.official.unknown, true);
      assert.equal(provider.official.items.length, 0);
    }
  } finally {
    await harness.close();
  }
});

test('管理接口：鉴权、渠道顺序、开关、密钥导入删除、日志分页、设置与调试', async () => {
  let searchCount = 0;
  const harness = await startGateway({
    config: {
      channels: { brave: ['brave-key-aaaaaa'], exa: [], tavily: ['tavily-key-bbbbbb'] },
      search_order: ['brave', 'tavily'],
      fetch_order: ['tavily'],
      settings: { cacheSearchTtlSeconds: 0, cacheFetchTtlSeconds: 0 },
    },
    mock: (req, res) => {
      if (req.path === '/brave/web/search') {
        searchCount++;
        return jsonResponse(res, 200, {
          web: {
            results: [
              {
                title: `Brave ${searchCount}`,
                url: `https://example.org/${searchCount}`,
                description: '摘要',
              },
            ],
          },
        });
      }
      if (req.path === '/tavily/search') {
        return jsonResponse(res, 200, {
          results: [{ title: 'Tavily 结果', url: 'https://example.org/t', content: '摘要' }],
        });
      }
      if (req.path === '/tavily/extract') {
        return jsonResponse(res, 200, {
          results: [{ url: 'https://example.org/doc', raw_content: 'Hi public document for keyword test' }],
        });
      }
      jsonResponse(res, 404, {});
    },
  });
  try {
    const missing = await harness.call('/v1/search', { query: 'x' }, '');
    assert.equal(missing.status, 401);
    const wrong = await harness.call('/admin/api/overview', {}, 'wrong-token');
    assert.equal(wrong.status, 401);
    const page = await fetch(`${harness.baseUrl}/`);
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.ok(html.toLowerCase().includes('<!doctype html'));

    const reordered = await harness.call('/admin/api/channels/order', {
      op: 'search',
      order: ['tavily', 'brave', 'exa'],
    });
    assert.equal(reordered.status, 200);
    assert.deepEqual(reordered.json.searchOrder, ['tavily', 'brave', 'exa']);
    const toggled = await harness.call('/admin/api/channels/toggle', {
      name: 'tavily',
      op: 'fetch',
      enabled: false,
    });
    assert.equal(toggled.status, 200);
    assert.equal(
      toggled.json.channels.find((c: any) => c.name === 'tavily').fetchEnabled,
      false,
    );
    const disabledFetch = await harness.call('/v1/fetch', { url: 'https://example.org/doc' });
    assert.equal(disabledFetch.status, 503);
    const badOrder = await harness.call('/admin/api/channels/order', { op: 'fetch', order: ['brave'] });
    assert.equal(badOrder.status, 400);

    const imported = await harness.call('/admin/api/keys/import', {
      provider: 'brave',
      keys: 'brave-new-key-111111 brave-new-key-222222 brave-new-key-111111',
    });
    assert.equal(imported.status, 200);
    assert.deepEqual(imported.json, { added: 2, duplicate: 1, total: 3 });
    const keys = await harness.call('/admin/api/keys', { provider: 'brave' });
    assert.equal(keys.json.providers[0].keys.length, 3);
    assert.equal(JSON.stringify(keys.json).includes('brave-new-key-111111'), false);
    const removed = await harness.call('/admin/api/keys/remove', {
      provider: 'brave',
      id: keyFingerprint('brave-new-key-111111'),
    });
    assert.equal(removed.status, 200);
    const keysAfter = await harness.call('/admin/api/keys', { provider: 'brave' });
    assert.equal(keysAfter.json.providers[0].keys.length, 2);
    const badImport = await harness.call('/admin/api/keys/import', { provider: 'brave', keys: 'short' });
    assert.equal(badImport.status, 400);

    for (let i = 0; i < 6; i++) {
      const res = await harness.call('/v1/search', { query: `log query ${i}` });
      assert.equal(res.status, 200);
    }
    const logs = await harness.call('/admin/api/logs', { page: 1, pageSize: 5 });
    assert.equal(logs.status, 200);
    assert.equal(logs.json.total, 7);
    assert.equal(logs.json.totalPages, 2);
    assert.equal(logs.json.rows.length, 5);
    const logsPage2 = await harness.call('/admin/api/logs', { page: 2, pageSize: 5 });
    assert.equal(logsPage2.json.rows.length, 2);
    const fetchLogs = await harness.call('/admin/api/logs', { op: 'fetch' });
    assert.equal(fetchLogs.json.total, 1);
    assert.equal(fetchLogs.json.rows[0].ok, false);

    const usage = await harness.call('/admin/api/usage', {});
    assert.equal(usage.status, 200);
    assert.equal(usage.json.today.total, 7);
    assert.equal(usage.json.today.ok, 6);
    assert.ok(usage.json.today.avgMs >= 0);
    assert.ok(Array.isArray(usage.json.daily) && usage.json.daily.length >= 1);

    const settings = await harness.call('/admin/api/settings/update', {
      settings: { cacheSearchTtlSeconds: 60, logRetentionDays: 14, timeoutMs: 5000 },
    });
    assert.equal(settings.status, 200);
    assert.equal(settings.json.settings.cacheSearchTtlSeconds, 60);
    assert.equal(settings.json.settings.logRetentionDays, 14);
    const saved = JSON.parse(readFileSync(join(harness.home, 'config.json'), 'utf8'));
    assert.equal(saved.settings.cacheSearchTtlSeconds, 60);
    assert.equal(saved.token, harness.token);
    assert.deepEqual(saved.channels.brave, ['brave-key-aaaaaa', 'brave-new-key-222222']);
    const invalidSetting = await harness.call('/admin/api/settings/update', { settings: { timeoutMs: 10 } });
    assert.equal(invalidSetting.status, 400);
    const unknownSetting = await harness.call('/admin/api/settings/update', { settings: { hack: 1 } });
    assert.equal(unknownSetting.status, 400);

    const cached1 = await harness.call('/v1/search', { query: 'cache me' });
    const cached2 = await harness.call('/v1/search', { query: 'cache me' });
    assert.equal(cached1.status, 200);
    assert.equal(cached2.status, 200);
    assert.equal(cached2.json.attempts.length, 0);
    const cleared = await harness.call('/admin/api/cache/clear', {});
    assert.equal(cleared.status, 200);
    assert.ok(cleared.json.removed >= 1);
    assert.equal(cleared.json.cache.entries, 0);

    const debugSearch = await harness.call('/admin/api/debug/search', { query: 'debug' });
    assert.equal(debugSearch.status, 200);
    assert.equal(debugSearch.json.status, 200);
    assert.equal(debugSearch.json.body.provider, 'tavily');
    assert.ok(debugSearch.json.meta.attempts.length >= 1);
    assert.equal(typeof debugSearch.json.meta.durationMs, 'number');

    await harness.call('/admin/api/channels/toggle', { name: 'tavily', op: 'fetch', enabled: true });
    const debugFetch = await harness.call('/admin/api/debug/fetch', {
      url: 'https://example.org/doc',
      page: 1,
      page_size: 5,
      keyword: 'public',
    });
    assert.equal(debugFetch.status, 200);
    assert.equal(debugFetch.json.status, 200);
    assert.equal(debugFetch.json.body.markdown.length, 5);
    assert.equal(debugFetch.json.meta.pageInfo.page, 1);
    assert.equal(debugFetch.json.meta.matches.length, 1);
    assert.equal(debugFetch.json.meta.cached, false);
  } finally {
    await harness.close();
  }
});
