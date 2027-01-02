import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { bearerMatches } from './security.ts';
import { ApiError, type GatewayService } from './service.ts';

const MAX_BODY = 65536;
const currentDir = dirname(fileURLToPath(import.meta.url));
const UI_PATH = resolve(currentDir, '..', 'public', 'index.html');

function securityHeaders(res: ServerResponse): void {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'none'; connect-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  );
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent) return;
  const payload = JSON.stringify(body);
  securityHeaders(res);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
  });
  res.end(payload);
}

function sendHtml(res: ServerResponse, status: number, html: string): void {
  if (res.headersSent) return;
  securityHeaders(res);
  const body = Buffer.from(html, 'utf8');
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const lenHeader = req.headers['content-length'];
  if (lenHeader !== undefined) {
    const len = Number(lenHeader);
    if (!Number.isInteger(len) || len <= 0 || len > MAX_BODY) {
      throw new ApiError(400, '请求体长度无效');
    }
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > MAX_BODY) throw new ApiError(400, '请求体过大');
    chunks.push(buf);
  }
  if (size === 0) throw new ApiError(400, '请求体为空');
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new ApiError(400, '请求体不是有效 JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ApiError(400, '请求体必须是 JSON 对象');
  }
  return parsed as Record<string, unknown>;
}

function parseOptionalNumber(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  return typeof value === 'number' ? value : Number.NaN;
}

function parseOptionalString(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  return typeof value === 'string' ? value : '';
}

function isAdminPath(path: string): boolean {
  return path.startsWith('/admin/api/');
}

export function createGatewayHttpServer(service: GatewayService): Server {
  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const method = req.method ?? 'GET';
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const path = url.pathname;
    if (method === 'GET' && (path === '/' || path === '/index.html')) {
      let html: string;
      try {
        html = readFileSync(UI_PATH, 'utf8');
      } catch {
        sendJson(res, 503, { error: '管理界面文件缺失' });
        return;
      }
      sendHtml(res, 200, html);
      return;
    }
    if (method === 'GET' && path === '/healthz') {
      sendJson(res, 200, { ok: true, pluginVersion: '1.1.0' });
      return;
    }
    if (method === 'POST' && path === '/invoke') {
      if (!bearerMatches(req.headers.authorization, service.getConfig().token)) { sendJson(res, 401, {}); return; }
      try {
        const body = await readJsonBody(req);
        const input = body.input && typeof body.input === 'object' && !Array.isArray(body.input) ? body.input as Record<string, unknown> : {};
        if (body.tool === 'reading_settings') {
          const settingsInput = body.input && typeof body.input === 'object' && !Array.isArray(body.input) ? body.input as Record<string, unknown> : {};
          const settings = settingsInput.op === 'save' ? service.saveReadingSettings(settingsInput.settings) : service.readingSettings();
          sendJson(res, 200, { status: 200, body: settings });
          return;
        }
        // Distinct wire names prevent a stale gateway from silently falling back to metered APIs.
        const controller = new AbortController();
        res.once('close', () => controller.abort());
        if (body.tool === 'free-web-search' || body.tool === 'free-web-fetch') {
          const result = body.tool === 'free-web-search' ? await service.freeSearch(input.query, controller.signal)
            : await service.executeFetch(input.url, { directOnly:true, signal:controller.signal });
          sendJson(res, 200, {status:result.status,body:result.body});
          return;
        }
        const result = body.tool === 'web_search' || body.tool === 'web-search' ? await service.executeSearch(input.query) : body.tool === 'web_fetch' || body.tool === 'web-fetch' ? await service.executeFetch(input.url, {
          page: parseOptionalNumber(input.page), pageSize: parseOptionalNumber(input.page_size ?? input.pageSize), keyword: parseOptionalString(input.keyword),
        }) : undefined;
        if (!result) { sendJson(res, 404, {}); return; }
        sendJson(res, 200, { status: result.status, body: result.body });
      } catch (error) { sendJson(res, error instanceof ApiError ? error.status : 500, {}); }
      return;
    }
    if (method !== 'POST') { sendJson(res, 404, {}); return; }
    if (!bearerMatches(req.headers.authorization, service.getConfig().token)) { sendJson(res, 401, {}); return; }
    const admin = isAdminPath(path);
    let body: Record<string, unknown>;
    try {
      body = await readJsonBody(req);
    } catch (error) {
      const status = error instanceof ApiError ? error.status : 400;
      sendJson(res, status, admin ? { error: error instanceof Error ? error.message : '请求无效' } : {});
      return;
    }
    try {
      if (path === '/v1/search') {
        const result = await service.executeSearch(body.query);
        sendJson(res, result.status, result.body);
        return;
      }
      if (path === '/v1/fetch') {
        const result = await service.executeFetch(body.url, {
          page: parseOptionalNumber(body.page),
          pageSize: parseOptionalNumber(body.page_size ?? body.pageSize),
          keyword: parseOptionalString(body.keyword),
        });
        sendJson(res, result.status, result.body);
        return;
      }
      if (path === '/refresh') {
        await service.refreshQuotas();
        sendJson(res, 200, {});
        return;
      }
      if (admin) {
        await handleAdmin(service, path, body, res);
        return;
      }
      sendJson(res, 404, {});
    } catch (error) {
      if (error instanceof ApiError) {
        sendJson(res, error.status, admin ? { error: error.message } : {});
        return;
      }
      console.error(`请求处理失败 ${path}:`, error instanceof Error ? error.message : error);
      sendJson(res, 500, admin ? { error: '服务器内部错误' } : {});
    }
  };

  return createServer((req, res) => {
    void handle(req, res).catch((error) => {
      console.error('HTTP 处理异常:', error);
      if (!res.headersSent) sendJson(res, 500, {});
      else res.end();
    });
  });
}

async function handleAdmin(
  service: GatewayService,
  path: string,
  body: Record<string, unknown>,
  res: ServerResponse,
): Promise<void> {
  switch (path) {
    case '/admin/api/overview':
      sendJson(res, 200, service.overview());
      return;
    case '/admin/api/channels':
      sendJson(res, 200, service.channelsView());
      return;
    case '/admin/api/channels/order':
      sendJson(res, 200, service.updateChannelOrder({ op: body.op, order: body.order }));
      return;
    case '/admin/api/channels/toggle':
      sendJson(
        res,
        200,
        service.toggleChannel({ name: body.name, op: body.op, enabled: body.enabled }),
      );
      return;
    case '/admin/api/keys':
      sendJson(res, 200, service.keysView(typeof body.provider === 'string' ? body.provider : undefined));
      return;
    case '/admin/api/keys/import':
      sendJson(res, 200, service.importKeys({ provider: body.provider, keys: body.keys }));
      return;
    case '/admin/api/keys/remove':
      sendJson(res, 200, service.removeKey({ provider: body.provider, id: body.id }));
      return;
    case '/admin/api/quotas':
      sendJson(res, 200, service.quotasView());
      return;
    case '/admin/api/refresh':
      sendJson(
        res,
        200,
        await service.refreshQuotas(typeof body.provider === 'string' ? body.provider : undefined),
      );
      return;
    case '/admin/api/usage':
      sendJson(res, 200, service.usageView());
      return;
    case '/admin/api/logs':
      sendJson(
        res,
        200,
        service.logsView({
          page: body.page !== undefined ? String(body.page) : undefined,
          pageSize: body.pageSize !== undefined ? String(body.pageSize) : undefined,
          op: typeof body.op === 'string' ? body.op : undefined,
          ok: typeof body.ok === 'boolean' ? String(body.ok) : undefined,
          provider: typeof body.provider === 'string' ? body.provider : undefined,
          cached: typeof body.cached === 'boolean' ? String(body.cached) : undefined,
        }),
      );
      return;
    case '/admin/api/settings':
      sendJson(res, 200, service.settingsView());
      return;
    case '/admin/api/settings/update': {
      const patch = body.settings && typeof body.settings === 'object' ? body.settings : body;
      sendJson(res, 200, service.updateSettings(patch));
      return;
    }
    case '/admin/api/cache/clear':
      sendJson(res, 200, service.clearCache());
      return;
    case '/admin/api/debug/search':
      sendJson(res, 200, await service.debugSearch(body.query));
      return;
    case '/admin/api/debug/fetch':
      sendJson(
        res,
        200,
        await service.debugFetch(body.url, {
          page: parseOptionalNumber(body.page),
          pageSize: parseOptionalNumber(body.page_size ?? body.pageSize),
          keyword: parseOptionalString(body.keyword),
        }),
      );
      return;
    default:
      sendJson(res, 404, { error: '接口不存在' });
  }
}
