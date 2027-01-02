// Network-free chat transport tests: fail closed, even with a full set of configured API keys.
import assert from 'node:assert/strict';
import test from 'node:test';
import { startGateway } from './helpers.ts';
import { FreeSearch } from '../src/free-search.ts';
import { GatewayDb } from '../src/db.ts';
import { KeyManager } from '../src/keys.ts';

const channels = { brave: ['test-brave-token'], tavily: ['test-tavily-token'], exa: ['test-exa-token'] };

test('direct invocation never contacts a provider, measures elapsed time, caches only useful documents', async (t) => {
  let clock = Date.now();
  let calls = 0;
  let paid = 0;
  const harness = await startGateway({
    config: { channels },
    now: () => clock,
    mock: () => {
      paid++;
    },
    htmlFetch: async (url) => {
      calls++;
      clock += 521;
      if (url.endsWith('/tls')) throw Object.assign(Error('certificate'), { code: 'SELF_SIGNED_CERT_IN_CHAIN' });
      if (url.endsWith('/timeout')) throw Error('request aborted');
      if (url.endsWith('/missing')) throw Error('HTTP 404');
      if (url.endsWith('/dynamic')) return '<nav>Home</nav><main>Log in</main>';
      assert.equal(url, 'https://example.org/read?locale=en');
      return `<article><p>${'A useful page of public documentation. '.repeat(15)}</p></article>`;
    },
  });
  t.after(harness.close);
  const read = async (path: string) =>
    (await harness.call('/invoke', { tool: 'free-web-fetch', input: { url: `https://example.org/${path}` } })).json;
  assert.equal((await read('read?locale=en#section')).status, 200);
  const cached = await harness.service.executeFetch('https://example.org/read?locale=en', { directOnly: true });
  assert.equal(cached.cached, true);
  assert.equal(calls, 1);
  for (const [name, code] of [
    ['dynamic', 'empty_content'],
    ['dynamic', 'empty_content'],
    ['timeout', 'timeout'],
    ['missing', 'not_found'],
    ['tls', 'network'],
    ['read?locale=password123', 'blocked_url'],
    ['read#route/private', 'blocked_url'],
  ]) {
    assert.equal((await read(name)).body.code, code);
  }
  const tls = await harness.service.executeFetch('https://example.org/tls', { directOnly: true });
  assert.equal(tls.durationMs, 521);
  assert.equal(tls.body.networkReason, 'tls_error');
  assert.equal(tls.attempts[0].durationMs, 521);
  assert.equal(calls, 7);
  const search = await harness.call('/invoke', { tool: 'free-web-search', input: { query: 'MDN' } });
  assert.equal(search.json.body.code, 'free_budget');
  assert.equal(paid, 0);
});

test('optional Basic fallback requires confirmed usage, makes one call and reuses cache', async (t) => {
  const harness = await startGateway({ config: { channels } });
  t.after(harness.close);
  const db = new GatewayDb(harness.home);
  t.after(() => db.close());
  const config = harness.service.getConfig();
  const keys = new KeyManager(db, Date.now);
  const account = { current_plan: 'Researcher', plan_limit: 1000, plan_usage: 900, paygo_usage: 0 };
  let calls = 0;
  let usage = 0;
  const free = new FreeSearch(async (url, init) => {
    if (url === 'https://api.tavily.com/usage') {
      usage++;
      return Response.json({ account });
    }
    assert.equal(url, 'https://api.tavily.com/search');
    assert.equal(init?.redirect, 'error');
    assert.equal(JSON.parse(String(init?.body)).search_depth, 'basic');
    calls++;
    return Response.json({ results: [{ title: 'Example', url: 'https://example.org/', content: 'Text' }] });
  }, keys);
  const run = () => free.run('query', config, new AbortController().signal);
  const old = process.env.ALDERA_TAVILY_FREE_BASIC;
  t.after(() => {
    if (old === undefined) delete process.env.ALDERA_TAVILY_FREE_BASIC;
    else process.env.ALDERA_TAVILY_FREE_BASIC = old;
  });
  delete process.env.ALDERA_TAVILY_FREE_BASIC;
  assert.equal((await run()).status, 503);
  assert.equal(usage, 0);
  process.env.ALDERA_TAVILY_FREE_BASIC = '1';
  assert.equal((await run()).status, 503);
  account.plan_usage = 1;
  account.paygo_usage = 1;
  assert.equal((await run()).status, 503);
  account.paygo_usage = 0;
  assert.equal((await run()).status, 200);
  assert.equal((await run()).status, 200);
  assert.equal(calls, 1);
  assert.equal(usage, 3);
  const limited = new FreeSearch(
    async () => new Response(null, { status: 429, headers: { 'retry-after': '45' } }),
    keys,
  );
  assert.deepEqual(await limited.run('fresh', config, new AbortController().signal), {
    status: 429,
    body: { code: 'rate_limited', retryable: true, retryAfterSeconds: 45 },
  });
});
