import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { checkPublicUrlSyntax, isPublicIp, PublicUrlError, assertPublicUrl } from '../src/security.ts';
import { keyFingerprint } from '../src/keys.ts';
import { startGateway } from './helpers.ts';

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
