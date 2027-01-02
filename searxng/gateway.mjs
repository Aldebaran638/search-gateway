// Authenticated Aldera adapter. The upstream, Docker and service credentials never come from tool arguments.
import { timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { healthy, home, instances, search } from './instance.mjs';

const expected = Buffer.from(`Bearer ${fs.readFileSync(path.join(home, 'token'), 'utf8').trim()}`);
const cache = new Map();
const pending = new Map();
let retryAt = 0;
function unavailable() {
  return {
    status: 503,
    body: {
      code: 'upstream_unavailable',
      retryable: true,
      retryAfterSeconds: Math.max(1, Math.ceil((retryAt - Date.now()) / 1000)),
    },
  };
}

async function lookup(request) {
  const query = request.input?.query;
  if (request.tool !== 'web-search' || typeof query !== 'string' || !query.trim() || query.length > 1000) {
    return { status: 400, body: { code: 'invalid_query', retryable: false } };
  }
  const item = instances().active;
  const key = `${item.id}:${query.trim()}`;
  const saved = cache.get(key);
  if (saved?.until > Date.now()) return { status: 200, body: { results: saved.results, cached: true } };
  if (pending.has(key)) return pending.get(key);
  if (pending.size >= 4 || retryAt > Date.now()) return unavailable();
  const task = search(item, query.trim(), AbortSignal.timeout(10000))
    .then((results) => {
      if (results.length) {
        if (cache.size >= 128) cache.delete(cache.keys().next().value);
        cache.set(key, { results, until: Date.now() + 300000 });
      }
      return { status: 200, body: { results, cached: false } };
    })
    .catch(() => {
      retryAt = Date.now() + 15000;
      return unavailable();
    })
    .finally(() => pending.delete(key));
  pending.set(key, task);
  return task;
}

http
  .createServer({ requestTimeout: 15000 }, async (req, res) => {
    const send = (status, data) => {
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify(data));
    };
    const received = Buffer.from(req.headers.authorization ?? '');
    if (received.length !== expected.length || !timingSafeEqual(received, expected)) return send(401, {});
    if (req.method === 'GET' && req.url === '/healthz') {
      try {
        await healthy(instances().active, AbortSignal.timeout(1200));
        return send(200, { ok: true, pluginVersion: '1.0.0' });
      } catch {
        return send(503, { ok: false });
      }
    }
    if (req.method !== 'POST' || req.url !== '/invoke') return send(404, {});
    try {
      let body = '';
      req.setEncoding('utf8');
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 16384) return send(413, {});
      }
      return send(200, await lookup(JSON.parse(body)));
    } catch {
      return send(400, {});
    }
  })
  .listen(Number(process.env.SEARXNG_GATEWAY_PORT ?? 4793), '127.0.0.1', function () {
    process.send?.({ port: this.address().port });
  });
