import { timingSafeEqual } from 'node:crypto';
import { promises as dns } from 'node:dns';
import { isIP } from 'node:net';

export class PublicUrlError extends Error {
  constructor(message = '仅允许公开网页地址') {
    super(message);
    this.name = 'PublicUrlError';
  }
}

const SENSITIVE_PATH = /(?:token|secret|signature|password|passwd|credential|session|authorization|api[-_]?key|bearer|\/private\/)/i;
const ALLOWED_QUERY_NAMES = new Set(['id', 'v', 'page', 'lang', 'version', 'p', 'q', 'query', 'search', 'type']);
const QUERY_VALUE = /^[\p{L}\p{N}\s_.:+\-]{1,200}$/u;
const DOMAIN_NAME = /^(?:[a-z0-9-]+\.)+[a-z]{2,63}$/;
const LOCAL_SUFFIXES = ['.local', '.internal', '.localhost', '.lan', '.home', '.arpa', '.onion'];

function decodeComponent(value: string): string {
  const replaced = value.replace(/\+/g, ' ');
  try {
    return decodeURIComponent(replaced);
  } catch {
    throw new PublicUrlError('网址编码无效');
  }
}

function parseIPv4(ip: string): number[] | null {
  if (isIP(ip) !== 4) return null;
  const parts = ip.split('.').map((p) => Number(p));
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) return null;
  return parts;
}

function isPublicIPv4(parts: number[]): boolean {
  const [a, b] = parts;
  if (a === 0) return false; // 0.0.0.0/8
  if (a === 10) return false;
  if (a === 100 && b >= 64 && b <= 127) return false; // CGNAT
  if (a === 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 0 && parts[2] === 0) return false;
  if (a === 192 && b === 0 && parts[2] === 2) return false;
  if (a === 192 && b === 88 && parts[2] === 99) return false;
  if (a === 192 && b === 168) return false;
  if (a === 198 && (b === 18 || b === 19)) return false;
  if (a === 198 && b === 51 && parts[2] === 100) return false;
  if (a === 203 && b === 0 && parts[2] === 113) return false;
  if (a >= 224) return false; // multicast / reserved / broadcast
  return true;
}

function parseIPv6(ip: string): bigint | null {
  if (isIP(ip) !== 6) return null;
  let body = ip;
  const zone = body.indexOf('%');
  if (zone >= 0) body = body.slice(0, zone);
  let tail: number[] = [];
  if (body.includes('.')) {
    const lastColon = body.lastIndexOf(':');
    const v4 = parseIPv4(body.slice(lastColon + 1));
    if (!v4) return null;
    tail = [(v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]];
    body = body.slice(0, lastColon);
  }
  const double = body.indexOf('::');
  if (double !== body.lastIndexOf('::')) return null;
  let groups: number[] = [];
  if (double >= 0) {
    const left = body.slice(0, double);
    const right = body.slice(double + 2);
    const leftGroups = left ? left.split(':').map((g) => parseInt(g, 16)) : [];
    const rightGroups = right ? right.split(':').map((g) => parseInt(g, 16)) : [];
    const total = leftGroups.length + rightGroups.length + tail.length;
    if (total > 8) return null;
    const zeros = new Array(8 - total).fill(0);
    groups = [...leftGroups, ...zeros, ...rightGroups, ...tail];
  } else {
    const parts = body ? body.split(':') : [];
    const parsed = parts.map((g) => parseInt(g, 16));
    groups = [...parsed, ...tail];
  }
  if (groups.length !== 8) return null;
  if (groups.some((g) => !Number.isInteger(g) || g < 0 || g > 0xffff)) return null;
  let value = 0n;
  for (const g of groups) value = (value << 16n) | BigInt(g);
  return value;
}

export function isPublicIp(ip: string): boolean {
  const v4 = parseIPv4(ip);
  if (v4) return isPublicIPv4(v4);
  const v6 = parseIPv6(ip);
  if (v6 === null) return false;
  // IPv4-mapped / compatible address: 一律拒绝，避免绕过 IPv4 私网检查
  if (v6 <= 0xffffffffn) return false;
  if ((v6 >> 32n) === 0xffffn) return false; // ::ffff:0:0/96
  if (v6 === 1n) return false;
  // 仅允许 2000::/3 全球单播，排除文档、基准与过渡保留段
  if ((v6 >> 125n) !== 0b001n) return false;
  const top16 = Number(v6 >> 112n);
  const next16 = Number((v6 >> 96n) & 0xffffn);
  if (top16 === 0x2001 && next16 === 0x0db8) return false;
  if (top16 === 0x2001 && next16 === 0x0002) return false;
  if (top16 === 0x2001 && (next16 & 0xfff0) === 0x0010) return false;
  if (top16 === 0x2001 && (next16 & 0xfff0) === 0x0020) return false;
  if (top16 === 0x2001 && next16 === 0x0000) return false;
  if (top16 === 0x2002) return false;
  return true;
}

export function checkPublicUrlSyntax(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 4096 || /[\s\\\x00-\x1f\x7f]/.test(value)) {
    throw new PublicUrlError('网址格式无效');
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new PublicUrlError('网址格式无效');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new PublicUrlError('仅支持 http/https');
  if (url.username || url.password) throw new PublicUrlError('链接不能包含凭据');
  if (url.hash) throw new PublicUrlError('链接不能包含片段');
  if (url.port && !((url.protocol === 'http:' && url.port === '80') || (url.protocol === 'https:' && url.port === '443'))) {
    throw new PublicUrlError('仅允许标准端口');
  }
  const host = url.hostname.toLowerCase();
  if (!host || host.startsWith('[') || host.length > 253 || !DOMAIN_NAME.test(host)) {
    throw new PublicUrlError('仅允许公开域名');
  }
  if (host.split('.').some((label) => !label || label.length > 63)) throw new PublicUrlError('域名无效');
  if (LOCAL_SUFFIXES.some((suffix) => host.endsWith(suffix))) throw new PublicUrlError('仅允许公开域名');

  let decodedPath = url.pathname;
  for (let i = 0; i < 2; i++) {
    try {
      decodedPath = decodeURIComponent(decodedPath);
    } catch {
      throw new PublicUrlError('网址编码无效');
    }
  }
  if (SENSITIVE_PATH.test(decodedPath)) throw new PublicUrlError('链接不能包含敏感路径或令牌');

  if (url.search.length > 1) {
    const raw = url.search.slice(1);
    for (const part of raw.split('&')) {
      if (!part) continue;
      const index = part.indexOf('=');
      if (index <= 0) throw new PublicUrlError('查询参数格式无效');
      const name = decodeComponent(part.slice(0, index));
      const val = decodeComponent(part.slice(index + 1));
      if (!(name === 'locale' && /^[a-z]{2}(?:-[a-z]{2})?$/i.test(val)) && !ALLOWED_QUERY_NAMES.has(name)) throw new PublicUrlError(`不允许的查询参数：${name}`);
      if (!QUERY_VALUE.test(val)) throw new PublicUrlError(`查询参数值无效：${name}`);
    }
  }
  return value;
}

export type DnsLookup = (hostname: string) => Promise<string[]>;

export const defaultDnsLookup: DnsLookup = async (hostname) => {
  const rows = await dns.lookup(hostname, { all: true, verbatim: true });
  return rows.map((row) => row.address);
};

export async function assertPublicUrl(value: unknown, lookup: DnsLookup = defaultDnsLookup): Promise<string> {
  const syntax = checkPublicUrlSyntax(value);
  const host = new URL(syntax).hostname;
  let addresses: string[];
  try {
    addresses = await lookup(host);
  } catch {
    throw new PublicUrlError('域名解析失败');
  }
  if (!addresses.length) throw new PublicUrlError('域名解析为空');
  for (const address of addresses) {
    if (!isPublicIp(address)) throw new PublicUrlError('拒绝内网或保留地址');
  }
  return syntax;
}

export function bearerMatches(header: string | undefined, token: string): boolean {
  if (!header || !header.startsWith('Bearer ')) return false;
  const supplied = Buffer.from(header.slice(7), 'utf8');
  const expected = Buffer.from(token, 'utf8');
  if (supplied.length !== expected.length) return false;
  return timingSafeEqual(supplied, expected);
}
