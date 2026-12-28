import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { normalizeConfig, saveConfigAtomic, type GatewayConfig, type GatewaySettings } from '../src/config.ts';
import { createGatewayHttpServer } from '../src/http.ts';
import { GatewayService } from '../src/service.ts';

export interface MockRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: IncomingMessage['headers'];
  body: string;
  json: unknown;
}

export type MockHandler = (req: MockRequest, res: ServerResponse) => void | Promise<void>;

export interface MockServer {
  url: string;
  port: number;
  requests: MockRequest[];
  close: () => Promise<void>;
}

export function jsonResponse(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(payload),
    ...headers,
  });
  res.end(payload);
}

export async function startMockServer(handler?: MockHandler): Promise<MockServer> {
  const requests: MockRequest[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    const rawUrl = req.url ?? '/';
    const parsed = new URL(rawUrl, 'http://127.0.0.1');
    const body = Buffer.concat(chunks).toString('utf8');
    let json: unknown = null;
    if (body) {
      try {
        json = JSON.parse(body);
      } catch {
        json = null;
      }
    }
    const record: MockRequest = {
      method: req.method ?? 'GET',
      path: parsed.pathname,
      query: parsed.searchParams,
      headers: req.headers,
      body,
      json,
    };
    requests.push(record);
    if (handler) {
      try {
        await handler(record, res);
      } catch (error) {
        if (!res.headersSent) jsonResponse(res, 500, { error: String(error) });
        else res.end();
      }
    } else {
      jsonResponse(res, 404, { error: 'no mock handler' });
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      }),
  };
}

export interface GatewayHarness {
  home: string;
  token: string;
  baseUrl: string;
  service: GatewayService;
  server: Server;
  call: (path: string, body?: unknown, token?: string) => Promise<{ status: number; json: any }>;
  close: () => Promise<void>;
}

export async function startGateway(options: {
  config?: Partial<Omit<GatewayConfig, 'settings'>> & { settings?: Partial<GatewaySettings> };
  mock?: MockHandler;
  htmlFetch?: (url: string, signal?: AbortSignal) => Promise<string>;
  lookup?: (hostname: string) => Promise<string[]>;
  now?: () => number;
  legacyLogs?: { ts: number; q: string; ms: number; ok: number; attempts: string }[];
  legacyConfig?: Record<string, unknown>;
  rawConfig?: Record<string, unknown>;
}): Promise<GatewayHarness> {
  const home = mkdtempSync(join(tmpdir(), 'search-gateway-test-'));
  const mock = options.mock ? await startMockServer(options.mock) : null;
  const token = typeof options.rawConfig?.token === 'string' ? options.rawConfig.token : 'test-token-0123456789abcdef';
  let config: GatewayConfig;
  if (options.rawConfig) {
    writeFileSync(join(home, 'config.json'), JSON.stringify(options.rawConfig, null, 2), { mode: 0o600 });
    config = normalizeConfig(options.rawConfig);
  } else {
    const baseProviderOptions = mock
      ? {
          brave: { base_url: `${mock.url}/brave` },
          exa: { base_url: `${mock.url}/exa`, admin_base_url: `${mock.url}/exa-admin` },
          tavily: { base_url: `${mock.url}/tavily` },
        }
      : {};
    config = normalizeConfig({
      token,
      channels: { brave: [], exa: [], tavily: [] },
      provider_options: baseProviderOptions,
      ...options.config,
    });
    saveConfigAtomic(home, config);
  }
  if (options.legacyConfig) {
    writeFileSync(join(home, 'config.json'), JSON.stringify(options.legacyConfig, null, 2), { mode: 0o600 });
  }
  if (options.legacyLogs) {
    const db = new DatabaseSync(join(home, 'logs.sqlite'));
    db.exec('CREATE TABLE logs(ts integer, q text, ms integer, ok integer, attempts text)');
    const stmt = db.prepare('INSERT INTO logs VALUES(?,?,?,?,?)');
    for (const row of options.legacyLogs) stmt.run(row.ts, row.q, row.ms, row.ok, row.attempts);
    db.close();
  }
  const service = new GatewayService({
    home,
    htmlFetch: options.htmlFetch ?? (async () => {
      throw new Error('htmlFetch not configured in test');
    }),
    lookup: options.lookup ?? (async () => ['93.184.216.34']),
    now: options.now,
    autoSync: false,
  });
  const server = createGatewayHttpServer(service);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;
  const call = async (path: string, body: unknown = {}, overrideToken?: string) => {
    const usedToken = overrideToken === undefined ? service.getConfig().token : overrideToken;
    const response = await fetch(`${baseUrl}${path}`, {
      method: 'POST',
      headers: {
        ...(usedToken ? { Authorization: `Bearer ${usedToken}` } : {}),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });
    const text = await response.text();
    let parsed: unknown = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = text;
    }
    return { status: response.status, json: parsed };
  };
  return {
    home,
    token: service.getConfig().token,
    baseUrl,
    service,
    server,
    call,
    close: async () => {
      service.stop();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
      if (mock) await mock.close();
      rmSync(home, { recursive: true, force: true });
    },
  };
}

export async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 1500,
  intervalMs = 20,
): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error('waitFor 超时');
}
