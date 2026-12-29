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
  noteChannelHealth,
  proxyRequest,
  selectChannels,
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

  test('429 瞬时资源池限流不首次冷却，按天配额才走长冷却', () => {
    expect(classifyUpstreamError(429, 'rate limit')).toEqual({
      action: 'failover',
      cooldownMs: RATE_LIMIT_COOLDOWN_MS,
      kind: 'rate_limit',
    });
    expect(RATE_LIMIT_COOLDOWN_MS).toBe(0);
    expect(classifyUpstreamError(429, 'resource pool tpm exhausted')).toEqual({
      action: 'failover',
      cooldownMs: 0,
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

  test('同源渠道遇上游 429 后跳过其余同地址渠道，不连带冷却，并给出限流提示', async () => {
    const key = 'test-encryption-key-1234567890';
    const apiKeyEnc = await encryptSecret('sk-upstream', key);
    const makeChannel = (id: number, name: string, base_url: string) => ({
      id,
      name,
      base_url,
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
    });
    const channels = [
      makeChannel(1, 's1', 'https://api.example.com'),
      makeChannel(2, 's2', 'https://api.example.com/'),
      makeChannel(3, 's3', 'https://other.example.com'),
    ];
    const writes: string[] = [];
    const env = {
      ENCRYPTION_KEY: key,
      DB: {
        prepare(sql: string) {
          return {
            bind() {
              return {
                all: async () => ({
                  results: sql.includes('FROM channels') ? channels : [],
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

    let fetchCalls = 0;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      fetchCalls++;
      return new Response('{"error":{"message":"resource pool tpm exhausted","code":"8"}}', {
        status: 429,
      });
    }) as typeof fetch;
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
          expect(message).toContain('尝试 2 个渠道');
          // 同地址的 s1/s2 只有一个会被真正尝试，另一个进入跳过清单
          expect(/s[12]（同地址渠道已触发上游限流，跳过）/.test(message)).toBe(true);
          expect(message).toContain('resource pool tpm exhausted');
          expect(message).toContain('上游返回 429');
        },
      );
      // 只有真正打到上游的 2 个渠道记了软失败，跳过的 s2 不写库
      expect(fetchCalls).toBe(2);
      expect(writes).toHaveLength(2);
      expect(writes.every((sql) => !sql.includes('cooldown_until') && !sql.includes('fail_count'))).toBe(true);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

// ---------------------------------------------------------------- 429 软失败与负载均衡

function makeTestChannel(
  id: number,
  name: string,
  base_url: string,
  weight = 1,
  extra: Record<string, unknown> = {},
) {
  return {
    id,
    name,
    base_url,
    api_key_enc: 'sk-test',
    status: 'enabled',
    priority: 0,
    weight,
    allow_all_models: 1,
    timeout_ms: 30_000,
    capabilities: '',
    extra_headers: '{}',
    inject_usage: 1,
    fail_count: 0,
    cooldown_until: 0,
    ...extra,
  };
}

function makeMockEnv(channels: unknown[], writes: string[] = [], binds: unknown[][] = []) {
  return {
    ENCRYPTION_KEY: 'test-encryption-key-1234567890',
    DB: {
      prepare(sql: string) {
        return {
          bind(...args: unknown[]) {
            binds.push(args);
            return {
              all: async () => ({
                results: sql.includes('FROM channels') ? channels : [],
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
}

describe('429 软失败：不冷却、不计熔断', () => {
  test('单次 429 只记 last_error 并软降权，渠道仍留在候选里', async () => {
    const key = 'test-encryption-key-1234567890';
    const apiKeyEnc = await encryptSecret('sk-upstream', key);
    const channel = makeTestChannel(901, 's429', 'https://api.example.com', 1, {
      api_key_enc: apiKeyEnc,
      fail_count: 2,
    });
    const writes: string[] = [];
    const env = makeMockEnv([channel], writes);

    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response('{"error":{"message":"resource pool tpm exhausted"}}', {
        status: 429,
      })) as typeof fetch;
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
      // 一次 429 后渠道不会被摘除，下次请求仍可参与调度
      const candidates = await selectChannels(env, 'some-model');
      expect(candidates.map((c) => c.channel.id)).toContain(901);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('连续 429 只降权不摘除，健康渠道优先承接流量', async () => {
    const a = makeTestChannel(911, 'a', 'https://a.example.com');
    const b = makeTestChannel(912, 'b', 'https://b.example.com');
    const env = makeMockEnv([a, b]);

    noteChannelHealth(911, 'rate_limit', Date.now());
    noteChannelHealth(911, 'rate_limit', Date.now());
    const order = (await selectChannels(env, 'some-model')).map((c) => c.channel.id);
    expect(order).toEqual([912, 911]);

    // 成功后健康因子逐步回升，两个渠道都仍在候选里
    for (let i = 0; i < 5; i++) noteChannelHealth(911, 'success', Date.now());
    const recovered = await selectChannels(env, 'some-model');
    expect(recovered.map((c) => c.channel.id).sort()).toEqual([911, 912]);
  });

  test('硬故障短冷却通过 MAX 保留已有长冷却', async () => {
    const key = 'test-encryption-key-1234567890';
    const apiKeyEnc = await encryptSecret('sk-upstream', key);
    const longCooldown = Date.now() + 6 * 3600_000;
    const channel = makeTestChannel(913, 's5xx', 'https://api.example.com', 1, {
      api_key_enc: apiKeyEnc,
      cooldown_until: longCooldown,
    });
    const writes: string[] = [];
    const binds: unknown[][] = [];
    const env = makeMockEnv([channel], writes, binds);

    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response('{"error":{"message":"upstream unavailable"}}', { status: 503 })) as typeof fetch;
    try {
      await proxyRequest(env, {
        model: 'some-model',
        endpoint: '/chat/completions',
        body: { messages: [{ role: 'user', content: 'hi' }] },
        stream: false,
      }).catch(() => undefined);
      expect(writes.some((sql) => sql.includes('MAX(cooldown_until, ?)'))).toBe(true);
      // 写入的是 30s 短冷却，由 SQL 的 MAX 与库中已有的 6h 长冷却取较大值
      expect(
        binds.some(
          (args) => typeof args[0] === 'number' && args[0] > Date.now() && args[0] < longCooldown,
        ),
      ).toBe(true);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe('selectChannels 平滑加权负载均衡', () => {
  test('不同地址按权重平滑轮转，低权重渠道不会连续命中', async () => {
    const a = makeTestChannel(921, 'a', 'https://a.example.com', 3);
    const b = makeTestChannel(922, 'b', 'https://b.example.com', 1);
    const env = makeMockEnv([a, b]);

    const picks: number[] = [];
    for (let i = 0; i < 8; i++) {
      picks.push((await selectChannels(env, 'some-model'))[0]!.channel.id);
    }
    expect(picks.filter((id) => id === 921)).toHaveLength(6);
    expect(picks.filter((id) => id === 922)).toHaveLength(2);
    expect(picks.join(',')).not.toContain('922,922');
  });

  test('同地址渠道聚成地址池，failover 优先跨地址再试冗余 Key', async () => {
    const s1 = makeTestChannel(931, 's1', 'https://same.example.com', 5);
    const s2 = makeTestChannel(932, 's2', 'https://same.example.com/', 5);
    const o1 = makeTestChannel(933, 'o1', 'https://other.example.com', 1);
    const env = makeMockEnv([s1, s2, o1]);

    const order = (await selectChannels(env, 'some-model')).map((c) => c.channel.id);
    expect(new Set(order)).toEqual(new Set([931, 932, 933]));
    // 前两个渠道来自不同地址，不会连续打同一个上游资源池
    expect(baseUrlOf(order[0]!)).not.toBe(baseUrlOf(order[1]!));
  });

  test('priority 仍是硬分组：高优先级渠道排在前面', async () => {
    const high = makeTestChannel(941, 'high', 'https://high.example.com', 1, { priority: 10 });
    const low = makeTestChannel(942, 'low', 'https://low.example.com', 100, { priority: 0 });
    const env = makeMockEnv([low, high]);

    const order = (await selectChannels(env, 'some-model')).map((c) => c.channel.id);
    expect(order).toEqual([941, 942]);
  });
});

function baseUrlOf(id: number): string {
  return {
    931: 'https://same.example.com',
    932: 'https://same.example.com/',
    933: 'https://other.example.com',
  }[id] as string;
}
