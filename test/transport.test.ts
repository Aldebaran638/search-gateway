import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { providerTransport } from '../src/provider-transport.ts';

const PROXY_KEYS = [
  'http_proxy',
  'HTTP_PROXY',
  'https_proxy',
  'HTTPS_PROXY',
  'no_proxy',
  'NO_PROXY',
] as const;

function clearProxyEnv(): void {
  for (const key of PROXY_KEYS) delete process.env[key];
}

async function listen(server: ReturnType<typeof createServer>): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as AddressInfo).port;
}

test('服务商 HTTP 请求遵循 HTTP_PROXY，HTTPS 请求遵循 HTTPS_PROXY 并发送 CONNECT', async () => {
  const snapshot = Object.fromEntries(PROXY_KEYS.map((key) => [key, process.env[key]]));
  const proxyHits: string[] = [];
  const proxy = createServer((req, res) => {
    proxyHits.push(req.url ?? '');
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('from proxy');
  });
  const proxyPort = await listen(proxy);
  const connectHits: string[] = [];
  const connectProxy = createTcpServer((socket) => {
    socket.once('data', (chunk) => {
      const first = chunk.toString('utf8').split('\r\n')[0] ?? '';
      if (first.startsWith('CONNECT ')) connectHits.push(first);
      socket.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n');
    });
  });
  await new Promise<void>((resolve) => connectProxy.listen(0, '127.0.0.1', resolve));
  const connectPort = (connectProxy.address() as AddressInfo).port;
  try {
    clearProxyEnv();
    process.env.HTTP_PROXY = `http://127.0.0.1:${proxyPort}`;
    const httpTransport = providerTransport();
    try {
      const response = await httpTransport.fetchImpl('http://provider.example.test/ping');
      assert.equal(await response.text(), 'from proxy');
      assert.deepEqual(proxyHits, ['http://provider.example.test/ping']);
    } finally {
      await httpTransport.close();
    }

    clearProxyEnv();
    process.env.HTTPS_PROXY = `http://127.0.0.1:${connectPort}`;
    const httpsTransport = providerTransport();
    try {
      await assert.rejects(httpsTransport.fetchImpl('https://provider.example.test/ping'));
      assert.deepEqual(connectHits, ['CONNECT provider.example.test:443 HTTP/1.1']);
    } finally {
      await httpsTransport.close();
    }
  } finally {
    await new Promise<void>((resolve) => proxy.close(() => resolve()));
    await new Promise<void>((resolve) => connectProxy.close(() => resolve()));
    clearProxyEnv();
    for (const key of PROXY_KEYS) if (snapshot[key] !== undefined) process.env[key] = snapshot[key];
  }
});

test('NO_PROXY 命中的服务商地址直连，不经过代理', async () => {
  const snapshot = Object.fromEntries(PROXY_KEYS.map((key) => [key, process.env[key]]));
  const proxyHits: string[] = [];
  const proxy = createServer((req, res) => {
    proxyHits.push(req.url ?? '');
    res.end('proxy');
  });
  const proxyPort = await listen(proxy);
  const direct = createServer((_req, res) => res.end('direct'));
  const directPort = await listen(direct);
  const transport = providerTransport();
  try {
    clearProxyEnv();
    process.env.HTTP_PROXY = `http://127.0.0.1:${proxyPort}`;
    process.env.NO_PROXY = '127.0.0.1';
    const response = await transport.fetchImpl(`http://127.0.0.1:${directPort}/direct`);
    assert.equal(await response.text(), 'direct');
    assert.deepEqual(proxyHits, []);
  } finally {
    await transport.close();
    await new Promise<void>((resolve) => proxy.close(() => resolve()));
    await new Promise<void>((resolve) => direct.close(() => resolve()));
    clearProxyEnv();
    for (const key of PROXY_KEYS) if (snapshot[key] !== undefined) process.env[key] = snapshot[key];
  }
});

test('未设置代理变量时服务商请求直接连接', async () => {
  const snapshot = Object.fromEntries(PROXY_KEYS.map((key) => [key, process.env[key]]));
  const direct = createServer((_req, res) => res.end('direct without proxy'));
  const directPort = await listen(direct);
  try {
    clearProxyEnv();
    const transport = providerTransport();
    try {
      const response = await transport.fetchImpl(`http://127.0.0.1:${directPort}/direct`);
      assert.equal(await response.text(), 'direct without proxy');
    } finally {
      await transport.close();
    }
  } finally {
    await new Promise<void>((resolve) => direct.close(() => resolve()));
    clearProxyEnv();
    for (const key of PROXY_KEYS) if (snapshot[key] !== undefined) process.env[key] = snapshot[key];
  }
});
