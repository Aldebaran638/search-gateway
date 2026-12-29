import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { assessMarkdown, extractHtmlDocument } from '../src/document.ts';
import { checkPublicUrlSyntax, isPublicIp, PublicUrlError, assertPublicUrl } from '../src/security.ts';
import { keyFingerprint } from '../src/keys.ts';
import { classifyProviderFailure } from '../src/failure.ts';
import { startGateway } from './helpers.ts';

test('网络故障分类保留脱敏原因，不暴露上游地址或凭据', () => {
  const cases = [
    ['fetch failed (SELF_SIGNED_CERT_IN_CHAIN)', 'tls_error', 'HTTPS 证书校验失败'],
    ['fetch failed (ENOTFOUND)', 'dns_error', '域名解析失败'],
    ['fetch failed (ECONNREFUSED)', 'connection_refused', '连接被拒绝'],
    ['fetch failed (UND_ERR_SOCKET)', 'connection_reset', '连接被重置'],
    ['fetch failed (UND_ERR_PRX_CONN)', 'proxy_error', '代理连接失败'],
  ] as const;
  for (const [message, networkReason, label] of cases) {
    const failure = classifyProviderFailure({
      op: 'search',
      error: new Error('All search providers failed'),
      warnings: [],
      attempts: [{ provider: 'brave', keyId: 'fingerprint', status: 0, durationMs: 1, error: message }],
      defaultRateSeconds: 30,
    });
    assert.equal(failure.code, 'network');
    assert.equal(failure.networkReason, networkReason);
    assert.ok(failure.message.includes(label));
    assert.ok(!failure.message.includes('https://'));
  }
  const mixed = classifyProviderFailure({
    op: 'search',
    error: null,
    warnings: [],
    attempts: [
      { provider: 'brave', keyId: 'a', status: 0, durationMs: 1, error: 'fetch failed (ENOTFOUND)' },
      { provider: 'exa', keyId: 'b', status: 0, durationMs: 1, error: 'fetch failed (ECONNREFUSED)' },
    ],
    defaultRateSeconds: 30,
  });
  assert.equal(mixed.networkReason, 'other');
  assert.equal(mixed.message, '搜索网络异常');
});

test('公开网址校验：拒绝内网、凭据、敏感参数与非标准端口', async () => {
  const rejected = [
    'http://localhost',
    'https://user:pass@example.org',
    'https://example.org/?token=x',
    'https://example.org/?ref=abc',
    'https://example.org/private/data',
    'http://127.0.0.1',
    'http://[::1]',
    'file:///tmp/doc',
    'https://example.org/#fragment',
    'https://example.org:8443/doc',
    'https://example.org./doc',
    'https://intranet.local/doc',
    'https://example.org/doc?page=1&undefined=1',
    'https://example.org/%2Fprivate%2Fdoc',
    'https://example.org/a b',
  ];
  for (const value of rejected) {
    assert.throws(() => checkPublicUrlSyntax(value), PublicUrlError, value);
  }
  assert.equal(checkPublicUrlSyntax('https://docs.python.org/3/?lang=en&page=2'), 'https://docs.python.org/3/?lang=en&page=2');
  assert.equal(checkPublicUrlSyntax('http://example.com/article'), 'http://example.com/article');
  assert.equal(
    checkPublicUrlSyntax('https://github.com/search?q=deepseek+computer+use+harness&type=repositories'),
    'https://github.com/search?q=deepseek+computer+use+harness&type=repositories',
  );
  assert.equal(
    checkPublicUrlSyntax('https://example.org/search?query=%E6%B5%8B%E8%AF%95&page=1'),
    'https://example.org/search?query=%E6%B5%8B%E8%AF%95&page=1',
  );

  await assert.rejects(
    () => assertPublicUrl('https://example.org', async () => ['192.168.1.2']),
    PublicUrlError,
  );
  await assert.rejects(
    () => assertPublicUrl('https://example.org', async () => ['93.184.216.34', '10.0.0.5']),
    PublicUrlError,
  );
  await assert.rejects(
    () => assertPublicUrl('https://example.org', async () => ['::ffff:8.8.8.8']),
    PublicUrlError,
  );
  await assert.rejects(
    () => assertPublicUrl('https://example.org', async () => []),
    PublicUrlError,
  );
  await assert.doesNotReject(() =>
    assertPublicUrl('https://example.org', async () => ['93.184.216.34', '2606:2800:220:1:248:1893:25c8:1946']),
  );
});

test('IP 分类：公网单播可通过，私网与保留段拒绝', () => {
  for (const ip of ['8.8.8.8', '1.1.1.1', '93.184.216.34', '172.32.0.1', '2606:2800:220:1:248:1893:25c8:1946']) {
    assert.equal(isPublicIp(ip), true, ip);
  }
  for (const ip of [
    '0.0.0.0',
    '10.1.2.3',
    '100.64.0.1',
    '127.0.0.1',
    '169.254.1.1',
    '172.16.0.1',
    '192.0.2.1',
    '192.168.1.2',
    '198.18.0.1',
    '224.0.0.1',
    '255.255.255.255',
    '::1',
    '::',
    'fe80::1',
    'fc00::1',
    'ff02::1',
    '2001:db8::1',
    '::ffff:8.8.8.8',
    'not-an-ip',
  ]) {
    assert.equal(isPublicIp(ip), false, ip);
  }
});

test('正文提取：Readability 过滤导航页脚，结构化 FAQ 可降级，导航壳可被识别', () => {
  const articleHtml = `<!doctype html><html><head><title>Microsoft Learn | Install</title></head><body>
  <header><nav><a href="/">Home</a><a href="/learn">Learn</a><a href="/training">Training</a></nav></header>
  <main><article><h1>Install the SDK</h1>
  <p>Run the installer and wait for the package to finish downloading. This paragraph explains the required setup steps in detail.</p>
  <p>After installation, verify the version command and then continue to the configuration section for the next steps.</p>
  <pre><code>npm install example-sdk</code></pre></article></main>
  <footer><a href="/privacy">Privacy</a><a href="/terms">Terms</a></footer></body></html>`;
  const article = extractHtmlDocument(articleHtml, 'https://learn.microsoft.com/example');
  assert.ok(article);
  assert.equal(article.mode, 'readability');
  assert.equal(article.markdown.includes('Install the SDK'), true);
  assert.equal(article.markdown.includes('npm install example-sdk'), true);
  assert.equal(article.markdown.includes('Privacy'), false);

  const faqHtml = `<!doctype html><html><head><title>Steam FAQ</title>
  <script type="application/ld+json">{"@context":"https://schema.org","@type":"FAQPage","mainEntity":[{"@type":"Question","name":"How do I install the game?","acceptedAnswer":{"@type":"Answer","text":"Open your library and choose Install."}}]}</script>
  </head><body><nav><a href="/">Home</a></nav><main><p>Help center</p></main></body></html>`;
  const faq = extractHtmlDocument(faqHtml, 'https://help.example.com/faq');
  assert.ok(faq);
  assert.equal(faq.markdown.includes('How do I install the game?'), true);
  assert.equal(faq.markdown.includes('Open your library and choose Install.'), true);

  const faqStore = JSON.stringify({
    faqs: {
      '1': {
        faq_id: '1',
        url_code: 'TEST-FAQ',
        title: 'Steam Families User Guide',
        content: '[h1]Steam Families Feature Overview[/h1]\n[b]Creating a Steam Family:[/b]\n[list]\n[*]Steam Families can contain up to 6 family members.\n[*]Steam Families can be managed via Steam Client, mobile device, or web browser.\n[/list]\n[h2]Frequently asked questions[/h2]\n[h3]Who can be in a Steam Family?[/h3]\nSteam Families is intended for a household of up to 6 close family members. This guide explains the requirements and how access works for every member of the family.\nRead the [url=https://help.steampowered.com/faqs/]support FAQ[/url] for more details.',
      },
    },
  }).replaceAll('"', '&quot;');
  const steamHtml = `<!doctype html><html><head><title>Steam Support :: Steam Families User Guide &amp; FAQ</title></head><body>
  <nav><a href="/login">Sign in</a><a href="/">Store</a><a href="/support">Support</a></nav>
  <div id="application_config" data-faqstore="${faqStore}"></div>
  <footer><a href="/privacy">Privacy</a></footer></body></html>`;
  const steam = extractHtmlDocument(steamHtml, 'https://help.steampowered.com/en/faqs/view/054C-3167-DD7F-49D4');
  assert.ok(steam);
  assert.equal(steam.mode, 'structured');
  assert.equal(steam.markdown.includes('Steam Families can contain up to 6 family members.'), true);
  assert.equal(steam.markdown.includes('[support FAQ](https://help.steampowered.com/faqs/)'), true);
  assert.equal(steam.markdown.includes('Sign in'), false);
  assert.equal(steam.markdown.includes('[h1]'), false);

  const learnHtml = `<!doctype html><html><head><title>Microsoft Learn | Example</title></head><body>
  <header><nav><a href="/">Home</a></nav></header><main><h1>Install the SDK</h1>
  <p>Run the installer and wait for the package to finish downloading. This paragraph explains the required setup steps in detail.</p>
  <p>After installation, verify the version command and then continue to the configuration section for the next steps.</p></main>
  <footer><a href="/privacy">Privacy</a></footer></body></html>`;
  const learn = extractHtmlDocument(learnHtml, 'https://learn.microsoft.com/example');
  assert.ok(learn);
  assert.equal(learn.markdown.includes('Run the installer and wait for the package'), true);
  assert.equal(learn.markdown.includes('Privacy'), false);

  assert.equal(assessMarkdown('[Home](https://example.org)\n[Sign in](https://example.org/login)\n[Privacy](https://example.org/privacy)').shell, true);
  assert.equal(assessMarkdown('A complete article paragraph. '.repeat(20)).shell, false);
});

test('初始化迁移：先备份配置和旧日志，保留密钥与历史记录', async () => {
  const legacyConfig = {
    token: 'legacy-token-0123456789abcdef',
    channels: {
      brave: ['legacy-brave-key-111111'],
      exa: ['legacy-exa-key-222222'],
      tavily: ['legacy-tavily-key-333333'],
    },
    off: [],
    exa_service: 'legacy-exa-service-444444',
  };
  const legacyAttempts = JSON.stringify([['brave', keyFingerprint('legacy-brave-key-111111'), 200]]);
  const harness = await startGateway({
    legacyConfig,
    legacyLogs: [
      { ts: 1798451635, q: '[search] old query', ms: 123, ok: 1, attempts: legacyAttempts },
      {
        ts: 1798451700,
        q: '[fetch] https://example.org/doc',
        ms: 456,
        ok: 0,
        attempts: JSON.stringify([['tavily', keyFingerprint('legacy-tavily-key-333333'), 422]]),
      },
    ],
  });
  try {
    const config = harness.service.getConfig();
    assert.equal(config.token, legacyConfig.token);
    assert.deepEqual(config.channels.brave, legacyConfig.channels.brave);
    assert.deepEqual(config.channels.exa, legacyConfig.channels.exa);
    assert.deepEqual(config.channels.tavily, legacyConfig.channels.tavily);
    assert.equal(config.exa_service, legacyConfig.exa_service);
    assert.equal(config.search_order.join(','), 'brave,exa,tavily');
    assert.equal(config.fetch_order.join(','), 'tavily,exa');

    const backupDir = harness.service.db.backup.directory;
    assert.equal(existsSync(join(backupDir, 'config.json')), true);
    assert.equal(existsSync(join(backupDir, 'logs.sqlite')), true);
    assert.equal(statSync(join(backupDir, 'config.json')).mode & 0o777, 0o600);
    assert.equal(JSON.parse(readFileSync(join(backupDir, 'config.json'), 'utf8')).token, legacyConfig.token);
    const oldDb = new DatabaseSync(join(harness.home, 'logs.sqlite'), { readOnly: true });
    const oldCount = oldDb.prepare('SELECT COUNT(*) AS count FROM logs').get() as { count: number };
    assert.equal(Number(oldCount.count), 2);
    oldDb.close();

    const logs = await harness.call('/admin/api/logs', { page: 1, pageSize: 20 });
    assert.equal(logs.status, 200);
    assert.equal(logs.json.total, 2);
    assert.equal(logs.json.rows[0].legacy, true);
    assert.equal(logs.json.rows[0].op, 'fetch');
    assert.equal(logs.json.rows[0].target, 'https://example.org/doc');
    assert.equal(logs.json.rows[0].attempts[0].keyId, keyFingerprint('legacy-tavily-key-333333'));
    assert.equal(logs.json.rows[1].op, 'search');
    assert.equal(logs.json.rows[1].target, 'old query');

    const serialized = JSON.stringify([
      harness.service.overview(),
      harness.service.keysView(),
      harness.service.settingsView(),
      harness.service.quotasView(),
    ]);
    for (const secret of [
      legacyConfig.token,
      ...legacyConfig.channels.brave,
      ...legacyConfig.channels.exa,
      ...legacyConfig.channels.tavily,
      'legacy-exa-service-444444',
    ]) {
      assert.equal(serialized.includes(secret), false, `响应不应包含密钥 ${secret.slice(0, 6)}…`);
    }
    assert.equal(JSON.stringify(config).includes('legacy-token-0123456789abcdef'), true);
  } finally {
    await harness.close();
  }
});

test('限流与超时在缺少上游 Retry-After 时使用默认重试窗口', () => {
  const rate = classifyProviderFailure({
    op: 'search',
    error: new Error('rate limited'),
    warnings: [{ provider: 'brave', code: 'rate_limit', message: 'brave: 429' }],
    attempts: [{ provider: 'brave', keyId: 'a', status: 429, durationMs: 10 }],
    defaultRateSeconds: 65,
    defaultTimeoutSeconds: 45,
  });
  assert.equal(rate.code, 'rate_limited');
  assert.equal(rate.retryAfterSeconds, 65);

  const timeout = classifyProviderFailure({
    op: 'search',
    error: new Error('request timed out'),
    warnings: [{ provider: 'brave', code: 'timeout', message: 'brave: timeout' }],
    attempts: [{ provider: 'brave', keyId: 'a', status: 0, durationMs: 1000, error: 'This operation was aborted' }],
    defaultRateSeconds: 65,
    defaultTimeoutSeconds: 45,
  });
  assert.equal(timeout.code, 'timeout');
  assert.equal(timeout.retryAfterSeconds, 45);

  const headerTimeout = classifyProviderFailure({
    op: 'search',
    error: new Error('request timed out'),
    warnings: [{ provider: 'brave', code: 'timeout', message: 'brave: timeout' }],
    attempts: [{ provider: 'brave', keyId: 'a', status: 0, durationMs: 1000 }],
    retryAfterSeconds: 12,
    defaultRateSeconds: 65,
    defaultTimeoutSeconds: 45,
  });
  assert.equal(headerTimeout.retryAfterSeconds, 12);
});
