// Host administrator's installer. No Docker access is exposed to the plugin protocol.
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { home, stateFile, instances, healthy, search } from './instance.mjs';

const image = 'docker.io/searxng/searxng:latest';
const label = 'org.aldera.searxng=1';
const run = promisify(execFile);
async function docker(...args) {
  const { stdout } = await run('docker', args, { timeout: 240000 });
  return stdout.trim();
}

async function validate(item) {
  const [info] = JSON.parse(await docker('inspect', item.id));
  const bindings = info.NetworkSettings.Ports['8080/tcp'];
  if (
    info.Config.Labels['org.aldera.searxng'] !== '1' ||
    info.Image !== item.image ||
    bindings?.length !== 1 ||
    bindings[0].HostIp !== '127.0.0.1' ||
    Number(bindings[0].HostPort) !== item.port
  )
    throw Error('Unexpected deployment');
  await healthy(item, AbortSignal.timeout(2000));
  const results = await search(item, 'MDN Fetch API', AbortSignal.timeout(12000));
  if (!results.length) throw Error('Candidate returned no public search results');
  console.log(
    'Probe:',
    results.length,
    'results;',
    results.slice(0, 3).map((row) => new URL(row.url).hostname),
  );
}

async function remove(item) {
  const owned = await docker('ps', '-aq', '--no-trunc', '--filter', `label=${label}`, '--filter', `id=${item.id}`);
  if (owned === item.id) await docker('rm', '-fv', item.id);
}

function activate(active, previous) {
  fs.writeFileSync(`${stateFile}.tmp`, JSON.stringify({ active, previous }), { mode: 0o600 });
  fs.renameSync(`${stateFile}.tmp`, stateFile);
  console.log('Active:', active.version, active.image, '127.0.0.1:' + active.port);
}

async function upgrade(current) {
  const pulled = await docker('pull', image);
  const digest = /^Digest: (sha256:[0-9a-f]{64})$/m.exec(pulled)?.[1];
  if (!digest) throw Error('Missing official image digest');
  const [info] = JSON.parse(await docker('image', 'inspect', `searxng/searxng@${digest}`));
  const labels = info.Config.Labels;
  const version = labels['org.opencontainers.image.version'];
  if (
    labels['org.opencontainers.image.source'] !== 'https://github.com/searxng/searxng' ||
    !/^\d{4}\.\d+\.\d+-[a-f0-9]+$/.test(version)
  )
    throw Error('Unrecognized upstream release');
  if (current.active?.image === info.Id) return healthy(current.active, AbortSignal.timeout(2500));
  if (current.previous?.image === info.Id) throw Error('Previously rolled back image; wait for a newer build');
  if (current.active && !(Date.parse(info.Created) > Date.parse(current.active.created)))
    throw Error('Not a newer build');
  const settings = path.join(home, 'settings.yml');
  if (!fs.existsSync(settings)) {
    fs.writeFileSync(
      settings,
      `use_default_settings: true\nserver:\n  secret_key: "${randomBytes(32).toString('hex')}"\n  limiter: false\n  image_proxy: false\nsearch:\n  formats: [html, json]\noutgoing:\n  request_timeout: 4.0\n  max_request_timeout: 7.0\n`,
      { flag: 'wx', mode: 0o444 },
    );
    fs.chmodSync(settings, 0o444);
  }
  const id = await docker(
    'run',
    '-d',
    '--label',
    label,
    '--name',
    `aldera-searxng-${randomBytes(5).toString('hex')}`,
    '--restart=unless-stopped',
    '--user=977:977',
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges',
    '--memory=512m',
    '--cpus=1',
    '--pids-limit=192',
    '--log-opt=max-size=2m',
    '--log-opt=max-file=2',
    '--tmpfs=/var/cache/searxng:uid=977,gid=977,size=64m',
    '--mount',
    `type=bind,src=${settings},dst=/etc/searxng/settings.yml,readonly`,
    '-p',
    '127.0.0.1::8080',
    '-e',
    'GRANIAN_WORKERS=1',
    info.Id,
  );
  const candidate = { id, image: info.Id, digest, version, created: info.Created };
  try {
    const port = await docker('port', id, '8080/tcp');
    candidate.port = Number(port.split(':').at(-1));
    for (let i = 0; i < 30; i++) {
      try {
        await healthy(candidate, AbortSignal.timeout(1000));
        break;
      } catch {
        await sleep(500);
      }
    }
    await validate(candidate);
    await sleep(3000);
    await healthy(candidate, AbortSignal.timeout(2000));
    activate(candidate, current.active);
  } catch (error) {
    await remove(candidate);
    throw error;
  }
  if (current.previous) await remove(current.previous);
}

const command = process.argv[2];
if (!['update', 'rollback', 'check', 'remove'].includes(command))
  throw Error('Expected update, rollback, check or remove');
fs.mkdirSync(home, { recursive: true, mode: 0o700 });
const stat = fs.lstatSync(home);
if (!stat.isDirectory() || stat.mode & 0o077 || stat.uid !== process.getuid())
  throw Error('Expected a private service directory');
const lock = path.join(home, 'deployment.lock');
fs.mkdirSync(lock);
try {
  const state = instances();
  if (command === 'update') await upgrade(state);
  if (command === 'check') await validate(state.active);
  if (command === 'rollback') {
    if (!state.previous) throw Error('No previous deployment');
    await validate(state.previous);
    activate(state.previous, state.active);
  }
  if (command === 'remove') {
    for (const item of [state.active, state.previous]) if (item) await remove(item);
    fs.rmSync(stateFile, { force: true });
  }
} finally {
  fs.rmdirSync(lock);
}
