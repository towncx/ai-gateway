/**
 * 上游错误分类的单元测试：确保普通 400 不会因宽泛文案被误判成渠道故障，
 * 而网络超时 / 5xx 会立刻拿到短冷却，不用等连续失败 3 次。
 */
import { describe, expect, test } from 'bun:test';
import { encryptSecret } from '../src/lib/crypto';
import {
  AUTH_COOLDOWN_MS,
  DAILY_QUOTA_COOLDOWN_MS,
  RATE_LIMIT_COOLDOWN_MS,
  TRANSIENT_COOLDOWN_MS,
  classifyUpstreamError,
  proxyRequest,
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

  test('404 换渠道但不冷却、不计熔断；408/5xx 首次即短冷却 30s', () => {
    expect(classifyUpstreamError(404, 'model not found')).toEqual({
      action: 'failover',
      cooldownMs: 0,
      kind: 'model_missing',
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

describe('proxyRequest / 失败原因透传', () => {
  test('502 汇总每个渠道的真实错误，不再只显示「上游返回可重试错误」', async () => {
    const key = 'test-encryption-key-1234567890';
    const apiKeyEnc = await encryptSecret('sk-upstream', key);
    const channel = {
      id: 1,
      name: 's1',
      base_url: 'https://api.example.com',
      api_key_enc: apiKeyEnc,
      status: 'enabled',
      priority: 0,
      weight: 1,
      allow_all_models: 1,
      timeout_ms: 30_000,
      capabilities: '',
      extra_headers: '{}',
      inject_usage: 1,
      fail_count: 0,
      cooldown_until: 0,
    };
    const env = {
      ENCRYPTION_KEY: key,
      DB: {
        prepare(sql: string) {
          return {
            bind() {
              return {
                all: async () => ({
                  results: sql.includes('FROM channels') ? [channel] : [],
                }),
                run: async () => ({ meta: { changes: 1 } }),
              };
            },
          };
        },
      },
    } as unknown as Parameters<typeof proxyRequest>[0];

    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response('{"error":{"message":"The model does not exist on this provider"}}', {
        status: 404,
      })) as typeof fetch;
    try {
      await proxyRequest(env, {
        model: 'some-model',
        endpoint: '/chat/completions',
        body: { messages: [{ role: 'user', content: 'hi' }] },
        stream: false,
      }).then(
        () => { throw new Error('should have failed'); },
        (err: unknown) => {
          const message = err instanceof Error ? err.message : String(err);
          expect(message).toContain('HTTP 404');
          expect(message).toContain('发出模型: some-model');
          expect(message).toContain('https://api.example.com/v1/chat/completions');
          expect(message).toContain('The model does not exist on this provider');
          expect(message).not.toContain('上游返回可重试错误');
          expect(message).toContain('核对渠道的模型映射 upstream_model');
        },
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('404 模型不存在只记 last_error，不累加 fail_count 也不触发冷却', async () => {
    const key = 'test-encryption-key-1234567890';
    const apiKeyEnc = await encryptSecret('sk-upstream', key);
    const channel = {
      id: 1,
      name: 's1',
      base_url: 'https://api.example.com',
      api_key_enc: apiKeyEnc,
      status: 'enabled',
      priority: 0,
      weight: 1,
      allow_all_models: 1,
      timeout_ms: 30_000,
      capabilities: '',
      extra_headers: '{}',
      inject_usage: 1,
      fail_count: 2,
      cooldown_until: 0,
    };
    const writes: string[] = [];
    const env = {
      ENCRYPTION_KEY: key,
      DB: {
        prepare(sql: string) {
          return {
            bind() {
              return {
                all: async () => ({
                  results: sql.includes('FROM channels') ? [channel] : [],
                }),
                run: async () => {
                  writes.push(sql);
                  return { meta: { changes: 1 } };
                },
              };
            },
          };
        },
      },
    } as unknown as Parameters<typeof proxyRequest>[0];

    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response('{"error":{"message":"model is not found"}}', { status: 404 })) as typeof fetch;
    try {
      await proxyRequest(env, {
        model: 'some-model',
        endpoint: '/chat/completions',
        body: { messages: [{ role: 'user', content: 'hi' }] },
        stream: false,
      }).catch(() => undefined);
      expect(writes).toHaveLength(1);
      expect(writes[0]).toContain('last_error');
      expect(writes[0]).not.toContain('fail_count');
      expect(writes[0]).not.toContain('cooldown_until');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
