import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { type Readable, type Transform } from 'node:stream';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import { assertPublicUrl, isPublicIp, PublicUrlError, type DnsLookup } from './security.ts';

const MAX_REDIRECTS = 4;
const MAX_BYTES = 4 * 1024 * 1024;
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);

interface LookupAddress {
  address: string;
  family: number;
}

type LookupCallback = (
  error: NodeJS.ErrnoException | null,
  address: string | LookupAddress[],
  family?: number,
) => void;

interface PublicRequestResult {
  status: number;
  headers: IncomingMessage['headers'];
  body: Buffer;
}

function lookupError(message: string): NodeJS.ErrnoException {
  const error = new Error(message) as NodeJS.ErrnoException;
  error.code = 'ENOTFOUND';
  return error;
}

function publicLookup(lookup: DnsLookup) {
  return (
    hostname: string,
    options: { all?: boolean; family?: number | string },
    callback: LookupCallback,
  ): void => {
    void lookup(hostname)
      .then((addresses) => {
        if (!addresses.length) return callback(lookupError('域名解析为空'), '', 0);
        if (addresses.some((address) => !isPublicIp(address))) {
          return callback(lookupError('拒绝内网或保留地址'), '', 0);
        }
        const family = typeof options.family === 'number' && options.family !== 0 ? options.family : undefined;
        const rows = addresses
          .map((address) => ({ address, family: isIP(address) }))
          .filter((row) => !family || row.family === family);
        if (!rows.length) return callback(lookupError('没有匹配的公开地址'), '', 0);
        if (options.all) return callback(null, rows);
        callback(null, rows[0].address, rows[0].family);
      })
      .catch(() => callback(lookupError('域名解析失败'), '', 0));
  };
}

function decoderFor(encoding: string): Transform | null {
  if (encoding === 'gzip' || encoding === 'x-gzip') return createGunzip();
  if (encoding === 'deflate') return createInflate();
  if (encoding === 'br') return createBrotliDecompress();
  return null;
}

async function readBody(response: IncomingMessage): Promise<Buffer> {
  const encoding = String(response.headers['content-encoding'] ?? '').trim().toLowerCase();
  let stream: Readable = response;
  if (encoding && encoding !== 'identity') {
    const decoder = decoderFor(encoding);
    if (!decoder) throw new Error(`不支持的压缩格式：${encoding}`);
    response.pipe(decoder);
    stream = decoder;
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    size += buffer.length;
    if (size > MAX_BYTES) {
      response.destroy();
      throw new Error('页面内容过大');
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

function decodeHtml(body: Buffer, contentType: string): string {
  const charset =
    /charset=["']?\s*([a-zA-Z0-9_-]+)/i.exec(contentType)?.[1] ??
    /<meta[^>]+charset=["']?\s*([a-zA-Z0-9_-]+)/i.exec(body.subarray(0, 4096).toString('latin1'))?.[1] ??
    'utf-8';
  try {
    return new TextDecoder(charset).decode(body);
  } catch {
    return new TextDecoder('utf-8').decode(body);
  }
}

function requestOnce(url: string, lookup: DnsLookup, signal: AbortSignal): Promise<PublicRequestResult> {
  const target = new URL(url);
  const transport = target.protocol === 'https:' ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    const request = transport(
      target,
      {
        method: 'GET',
        signal,
        lookup: publicLookup(lookup),
        headers: {
          'User-Agent': 'Mozilla/5.0 (compatible; PiSearchGateway/1.0)',
          Accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.1',
          'Accept-Encoding': 'gzip, deflate, br',
          'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
        },
      },
      (response) => {
        const status = response.statusCode ?? 0;
        const locationHeader = response.headers.location;
        const location = Array.isArray(locationHeader) ? locationHeader[0] : locationHeader;
        if (REDIRECT_STATUS.has(status) && location) {
          response.resume();
          resolve({ status, headers: response.headers, body: Buffer.alloc(0) });
          return;
        }
        if (status < 200 || status >= 300) {
          response.resume();
          reject(new Error(`HTTP ${status}`));
          return;
        }
        const contentType = String(response.headers['content-type'] ?? '').toLowerCase();
        if (contentType && !/^(text\/html|application\/xhtml\+xml|text\/plain)/.test(contentType)) {
          response.resume();
          reject(new Error('目标不是网页文本'));
          return;
        }
        const length = Number(response.headers['content-length'] ?? 0);
        if (Number.isFinite(length) && length > MAX_BYTES) {
          response.destroy();
          reject(new Error('页面内容过大'));
          return;
        }
        void readBody(response)
          .then((body) => resolve({ status, headers: response.headers, body }))
          .catch(reject);
      },
    );
    request.on('error', reject);
    request.end();
  });
}

export async function fetchPublicHtml(
  url: string,
  lookup: DnsLookup,
  options: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<{ url: string; html: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 10000);
  const signal = options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;
  try {
    let current = await assertPublicUrl(url, lookup);
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const result = await requestOnce(current, lookup, signal);
      if (REDIRECT_STATUS.has(result.status)) {
        if (hop === MAX_REDIRECTS) throw new PublicUrlError('重定向次数过多');
        const rawLocation = result.headers.location;
        const location = Array.isArray(rawLocation) ? rawLocation[0] : rawLocation;
        if (!location) throw new PublicUrlError('重定向缺少目标地址');
        current = await assertPublicUrl(new URL(location, current).href, lookup);
        continue;
      }
      if (!result.body.length) throw new Error('页面内容为空');
      return { url: current, html: decodeHtml(result.body, String(result.headers['content-type'] ?? '')) };
    }
    throw new PublicUrlError('重定向次数过多');
  } finally {
    clearTimeout(timer);
  }
}
