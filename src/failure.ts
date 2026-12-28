import { GatewayError, type ProviderWarning } from 'search2ai/core';
import type { AttemptRecord } from './db.ts';

export type FailureCode =
  | 'invalid_query'
  | 'invalid_request'
  | 'blocked_url'
  | 'not_configured'
  | 'rate_limited'
  | 'auth_failed'
  | 'upstream_rejected'
  | 'timeout'
  | 'network'
  | 'upstream_unavailable'
  | 'empty_content'
  | 'service_unavailable';

export interface FailureInfo {
  code: FailureCode;
  message: string;
  retryable: boolean;
  retryAfterSeconds?: number;
}

export interface ProviderFailureInput {
  op: 'search' | 'fetch';
  error: unknown;
  warnings: ProviderWarning[];
  attempts: AttemptRecord[];
  retryAfterSeconds?: number;
  defaultRateSeconds: number;
  stoppedBy400?: boolean;
}

export function failureStatus(code: FailureCode): number {
  if (code === 'invalid_query' || code === 'invalid_request' || code === 'blocked_url' || code === 'upstream_rejected') {
    return 400;
  }
  if (code === 'rate_limited') return 429;
  if (code === 'timeout') return 504;
  return 503;
}

export function publicFailureBody(
  failure: FailureInfo,
  attempts: [string, string | null, number][],
): Record<string, unknown> {
  return {
    error: failure.message,
    code: failure.code,
    retryable: failure.retryable,
    ...(failure.retryAfterSeconds !== undefined ? { retryAfterSeconds: failure.retryAfterSeconds } : {}),
    attempts,
  };
}

function allCodes(codes: Set<string>, wanted: string): boolean {
  return codes.size > 0 && [...codes].every((code) => code === wanted);
}

export function classifyProviderFailure(input: ProviderFailureInput): FailureInfo {
  const codes = new Set(input.warnings.map((warning) => warning.code));
  const statuses = new Set<number>();
  for (const warning of input.warnings) {
    if (warning.status) statuses.add(warning.status);
  }
  for (const attempt of input.attempts) {
    if (attempt.status > 0) statuses.add(attempt.status);
  }
  const errorCode = input.error instanceof GatewayError ? input.error.code : undefined;
  const messageText = input.error instanceof Error ? input.error.message.toLowerCase() : '';
  const timedOut =
    codes.has('timeout') ||
    /timed out|timeout|aborted|abort/.test(messageText) ||
    input.attempts.some((attempt) => attempt.error ? /timed out|timeout|aborted|abort/i.test(attempt.error) : false);
  const fetch = input.op === 'fetch';
  const notConfigured =
    errorCode === 'no_provider' ||
    allCodes(codes, 'not_configured') ||
    (!fetch && input.attempts.length === 0 && codes.size === 0 && !timedOut);
  if (notConfigured) {
    return {
      code: 'not_configured',
      message: fetch ? '抓取服务未配置可用渠道' : '搜索服务未配置可用渠道',
      retryable: false,
    };
  }
  if (
    input.stoppedBy400 ||
    statuses.has(400) ||
    (codes.has('bad_request') && !codes.has('network') && !codes.has('rate_limit'))
  ) {
    return {
      code: 'upstream_rejected',
      message: fetch ? '网页被上游拒绝读取' : '搜索请求被上游拒绝',
      retryable: false,
    };
  }
  const onlyAuth =
    allCodes(codes, 'auth') ||
    (statuses.size > 0 && [...statuses].every((status) => status === 401 || status === 403));
  if (onlyAuth) {
    return {
      code: 'auth_failed',
      message: fetch ? '抓取服务认证异常' : '搜索服务认证异常',
      retryable: false,
    };
  }
  if (codes.has('rate_limit') || statuses.has(429) || statuses.has(432) || statuses.has(402)) {
    return {
      code: 'rate_limited',
      message: fetch ? '读取服务请求过于频繁' : '搜索服务请求过于频繁',
      retryable: true,
      retryAfterSeconds: input.retryAfterSeconds ?? input.defaultRateSeconds,
    };
  }
  if (timedOut) {
    return {
      code: 'timeout',
      message: fetch ? '网页读取超时' : '搜索超时',
      retryable: true,
    };
  }
  if (codes.has('network') || statuses.has(0)) {
    return {
      code: 'network',
      message: fetch ? '网页读取网络异常' : '搜索网络异常',
      retryable: true,
    };
  }
  if (codes.has('auth')) {
    return {
      code: 'auth_failed',
      message: fetch ? '抓取服务认证异常' : '搜索服务认证异常',
      retryable: false,
    };
  }
  if (fetch && allCodes(codes, 'empty')) {
    return {
      code: 'empty_content',
      message: '未提取到网页正文',
      retryable: false,
    };
  }
  if (codes.has('upstream') || [...statuses].some((status) => status >= 500)) {
    return {
      code: 'upstream_unavailable',
      message: fetch ? '网页读取上游服务异常' : '搜索上游服务异常',
      retryable: true,
    };
  }
  return {
    code: 'service_unavailable',
    message: fetch ? '网页暂时无法读取' : '搜索服务暂时不可用',
    retryable: true,
  };
}
