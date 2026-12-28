/**
 * 上游错误分类的单元测试：确保普通 400 不会因宽泛文案被误判成渠道故障，
 * 而网络超时 / 5xx 会立刻拿到短冷却，不用等连续失败 3 次。
 */
import { describe, expect, test } from 'bun:test';
import {
  AUTH_COOLDOWN_MS,
  DAILY_QUOTA_COOLDOWN_MS,
  RATE_LIMIT_COOLDOWN_MS,
  TRANSIENT_COOLDOWN_MS,
  classifyUpstreamError,
} from '../src/lib/upstream';

describe('classifyUpstreamError', () => {
  test('普通 400 即使带 quota / authentication / unauthorized 等词也原样回传', () => {
    const bodies = [
      '{"error":{"message":"Your prompt exceeds the context quota"}}',
      '{"error":{"message":"Invalid authentication header in request"}}',
      '{"error":{"message":"Unauthorized model requested"}}',
      '{"error":{"message":"token quota exceeded for this request"}}',
      '{"error":{"message":"请求包含限流参数，请检查"}}',
      '{"error":{"message":"permission denied for model foo"}}',
    ];
    for (const body of bodies) {
      expect(classifyUpstreamError(400, body)).toEqual({ action: 'return', kind: 'caller' });
    }
  });

  test('400 里的明确欠费/余额不足仍是渠道故障', () => {
    expect(classifyUpstreamError(400, '{"error":{"message":"Insufficient balance, please recharge"}}')).toEqual({
      action: 'failover',
      cooldownMs: AUTH_COOLDOWN_MS,
      kind: 'channel_auth',
    });
    expect(classifyUpstreamError(400, '账号余额不足')).toEqual({
      action: 'failover',
      cooldownMs: AUTH_COOLDOWN_MS,
      kind: 'channel_auth',
    });
  });

  test('401/402/403 硬状态码走渠道鉴权长冷却', () => {
    for (const status of [401, 402, 403]) {
      expect(classifyUpstreamError(status, 'anything')).toEqual({
        action: 'failover',
        cooldownMs: AUTH_COOLDOWN_MS,
        kind: 'channel_auth',
      });
    }
  });

  test('429 走限流冷却，按天配额走长冷却', () => {
    expect(classifyUpstreamError(429, 'rate limit')).toEqual({
      action: 'failover',
      cooldownMs: RATE_LIMIT_COOLDOWN_MS,
      kind: 'rate_limit',
    });
    expect(classifyUpstreamError(429, 'Daily RPD quota exceeded')).toEqual({
      action: 'failover',
      cooldownMs: DAILY_QUOTA_COOLDOWN_MS,
      kind: 'daily_quota',
    });
  });

  test('404 换渠道但不冷却；408/5xx 首次即短冷却 30s', () => {
    expect(classifyUpstreamError(404, 'model not found')).toEqual({
      action: 'failover',
      cooldownMs: 0,
      kind: 'upstream',
    });
    for (const status of [408, 500, 502, 503, 504]) {
      expect(classifyUpstreamError(status, 'authentication service unavailable')).toEqual({
        action: 'failover',
        cooldownMs: TRANSIENT_COOLDOWN_MS,
        kind: 'upstream',
      });
    }
    expect(TRANSIENT_COOLDOWN_MS).toBe(30_000);
  });
});
