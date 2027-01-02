// Isolated blue/green rollout using local HTTP search fixtures and a disposable Docker CLI stand-in.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

test('SearXNG checks a candidate before promotion and keeps failed or rolled-back images inactive', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'searxng-test-'));
  const server = http.createServer((req, res) => {
    if (req.url === '/healthz') return res.end('OK');
    if (!req.url?.startsWith('/search?')) return res.writeHead(404).end();
    const results = fail ? [] : [{ title: 'Public', url: 'https://example.org/', content: 'Sample' }];
    res.end(JSON.stringify({ results }));
  });
  let fail = false;
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  t.after(() => {
    server.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const program = path.join(root, 'docker');
  fs.writeFileSync(
    program,
    `#!/usr/bin/env node
const args=process.argv.slice(2),port=process.env.TEST_PORT;
const n=process.env.BUILD,id=n.repeat(64);
const info={Id:'sha256:'+id,Created:'2026-12-0'+n+'T00:00:00Z',Config:{Labels:{'org.opencontainers.image.source':'https://github.com/searxng/searxng','org.opencontainers.image.version':'2026.12.'+n+'-aaaa'}}};
switch(args[0]){
case 'pull':console.log('Digest: sha256:'+id);break;
case 'image':console.log(JSON.stringify([info]));break;
case 'run':console.log(id);break;
case 'port':console.log('127.0.0.1:'+port);break;
case 'inspect':console.log(JSON.stringify([{Image:'sha256:'+args[1],Config:{Labels:{'org.aldera.searxng':'1'}},NetworkSettings:{Ports:{'8080/tcp':[{HostIp:'127.0.0.1',HostPort:port}]}}}]));break;
case 'ps':console.log(id);break;
case 'rm':require('node:fs').appendFileSync(process.env.HOME+'/removed',args[2]);break;
default:process.exit(1);
}`,
    { mode: 0o700 },
  );
  const run = (command: string, build: number) =>
    promisify(execFile)(process.execPath, [path.join(import.meta.dirname, '../searxng/deploy.mjs'), command], {
      env: { HOME: root, PATH: `${root}:${process.env.PATH}`, BUILD: String(build), TEST_PORT: String(addr.port) },
    });
  const active = () =>
    JSON.parse(fs.readFileSync(path.join(root, '.pi-mobile/searxng/instances.json'), 'utf8')).active.id[0];
  await run('update', 1);
  assert.equal(active(), '1');
  fail = true;
  await assert.rejects(run('update', 2), /no public search results/);
  assert.equal(active(), '1');
  assert.equal(fs.readFileSync(path.join(root, 'removed'), 'utf8'), '2'.repeat(64));
  fail = false;
  await run('update', 3);
  assert.equal(active(), '3');
  await run('rollback', 3);
  assert.equal(active(), '1');
  await assert.rejects(run('update', 3), /rolled back/);
  assert.equal(active(), '1');
});
