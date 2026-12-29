/**
 * 下游 OpenAI 兼容 API。
 *
 * 只做 OpenAI 兼容协议的转发：
 *
 *   * 通用透传：POST /v1/<path> 转发到上游同名端点，/chat/completions、/completions、
 *     /embeddings、/moderations 都是这样走的，无需逐个实现。
 *
 * 转发前做鉴权与模型白名单校验，响应结束后写请求日志。
 * （Responses / Anthropic 协议翻译已移除：本网关只对外提供 OpenAI chat 协议。）
 */

import { authenticate } from '../lib/auth.js';
import { emptyUsage, estimateTokensFromBody, type TokenUsage } from '../lib/billing.js';
import { all, first, getModel, recordUsage } from '../lib/db.js';
import { ApiError, badRequest, errorResponse, notFound } from '../lib/errors.js';
import { canUseModel, parseAllowedModels } from '../lib/modelAccess.js';
import {
  proxyRequest,
  type ProxyOutcome,
  type RouteContext,
  type RouteTarget,
} from '../lib/upstream.js';
import type { AuthContext, Env, ModelRow, UsageEntry } from '../types.js';

/** 下游 API 的版本前缀。转发前需要剥掉，由 buildUpstreamUrl 按上游 base_url 决定是否补回 */
const DOWNSTREAM_PREFIX = '/v1';

/** 允许透传的端点白名单，避免把 /v1/files 之类意外代理出去 */
const ALLOWED_ENDPOINTS = new Set([
  '/v1/chat/completions',
  '/v1/completions',
  '/v1/embeddings',
  '/v1/moderations',
]);

export async function handleModels(request: Request, env: Env): Promise<Response> {
  const auth = await authenticate(request, env);

  const models = await all<ModelRow>(
    env.DB.prepare('SELECT * FROM models WHERE enabled = 1 ORDER BY id ASC'),
  );

  /*
   * 只列出「当前至少有一个启用渠道能服务」的模型。
   *
   * 否则调用方会在列表里看到一个没有任何渠道映射的模型，选中后才收到
   * 「没有可用渠道支持模型」——列表结构与真实可调用能力不一致。
   * 只要存在 allow_all_models 的启用渠道，就等于全部模型都能透传。
   */
  const servable = await servableModels(env);
  const allowed = parseAllowedModels(auth.key.allowed_models);
  const allowedSet = allowed === null ? null : new Set(allowed);
  const visible = models.filter(
    (m) => (!servable || servable.has(m.id)) && (!allowedSet || allowedSet.has(m.id)),
  );

  return Response.json({
    object: 'list',
    data: visible.map((m) => ({
      id: m.id,
      object: 'model',
      created: Math.floor(m.created_at / 1000),
      owned_by: 'ai-gateway',
      permission: [],
      root: m.id,
      parent: null,
      display_name: m.display_name || m.id,
    })),
  });
}

/**
 * 当前可服务的模型集合。
 *
 * 返回 null 表示「全部模型都可服务」（存在 allow_all_models 的启用渠道）。
 */
async function servableModels(env: Env): Promise<Set<string> | null> {
  const anyAll = await first<{ n: number }>(
    env.DB.prepare(
      "SELECT COUNT(*) AS n FROM channels WHERE status = 'enabled' AND allow_all_models = 1",
    ),
  );
  if ((anyAll?.n ?? 0) > 0) return null;

  const rows = await all<{ model: string }>(
    env.DB.prepare(
      `SELECT DISTINCT cm.model AS model
         FROM channel_models cm
         JOIN channels c ON c.id = cm.channel_id
        WHERE c.status = 'enabled'`,
    ),
  );
  return new Set(rows.map((r) => r.model));
}

/**
 * 只依赖 waitUntil 的最小接口，避免与 workers-types 各版本的
 * ExecutionContext 泛型签名耦合。
 */
export interface BackgroundTasks {
  waitUntil(promise: Promise<unknown>): void;
}

/** 密钥「最后使用时间」的写入间隔：距上次写入不足这个时长就不再写，省一次 D1 写入 */
const KEY_TOUCH_INTERVAL_MS = 60_000;

export async function handleProxy(
  request: Request,
  env: Env,
  ctx: BackgroundTasks,
  /** 管理后台代选 Key 时传入已校验的上下文，跳过 Bearer 明文解析 */
  authOverride?: AuthContext,
): Promise<Response> {
  const started = Date.now();
  let userId: number | null = null;
  let keyId: number | null = null;
  let touchKey = true;
  let model: string | null = null;
  let channelId: number | null = null;
  let upstreamModel: string | null = null;
  let stream = 0;

  const ip = request.headers.get('cf-connecting-ip') ?? '';
  const ua = request.headers.get('user-agent') ?? '';

  try {
    const auth = authOverride ?? (await authenticate(request, env));
    userId = auth.user.id;
    keyId = auth.key.id;
    // 鉴权时已经读到该密钥，顺带判断「最后使用时间」是否值得再写一次
    touchKey =
      auth.key.last_used_at == null || Date.now() - auth.key.last_used_at >= KEY_TOUCH_INTERVAL_MS;

    // 下游路径形如 /v1/chat/completions。上游拼接时 buildUpstreamUrl 会自行补版本前缀
    // （裸域名补 /v1，已带路径的原样拼接），因此这里必须先剥掉 /v1，
    // 否则会拼成 /v1/v1/chat/completions 并收到 404。
    const pathname = new URL(request.url).pathname.replace(/\/+$/, '');
    if (!ALLOWED_ENDPOINTS.has(pathname)) {
      throw notFound(`不支持的端点 ${pathname}`);
    }
    const endpoint = pathname.slice(DOWNSTREAM_PREFIX.length) || '/';

    const contentType = request.headers.get('content-type') ?? '';
    if (!contentType.includes('application/json')) {
      throw badRequest('请求体必须是 application/json');
    }

    let body: Record<string, unknown>;
    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {
      throw badRequest('请求体不是合法 JSON');
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw badRequest('请求体必须是 JSON 对象');
    }

    const rawModel = body.model;
    if (typeof rawModel !== 'string' || rawModel.trim() === '') {
      throw badRequest('缺少必填参数 model', 'model');
    }
    model = rawModel.trim();
    stream = body.stream === true ? 1 : 0;

    if (!canUseModel(auth.key.allowed_models, model)) {
      throw new ApiError(
        403,
        `此 API Key 无权使用模型「${model}」`,
        'permission_error',
        'model_not_allowed',
        'model',
      );
    }

    const modelRow = await getModel(env.DB, model);
    if (!modelRow || modelRow.enabled !== 1) {
      throw new ApiError(
        404,
        `模型「${model}」不存在或未启用，可用模型请查询 GET /v1/models`,
        'invalid_request_error',
        'model_not_found',
        'model',
      );
    }

    const route = chatRoute(endpoint);
    const outcome: ProxyOutcome = await proxyRequest(env, {
      body,
      model,
      endpoint,
      stream: stream === 1,
      signal: request.signal,
      route,
    });

    channelId = outcome.channel.id;
    upstreamModel = outcome.upstreamModel;

    // 所有端点都是 OpenAI 兼容透传：直接复用上游响应体
    const responseBody = outcome.response.body;

    const requestId = crypto.randomUUID();
    const headers = new Headers(outcome.response.headers);
    headers.set('x-request-id', requestId);
    headers.set('x-gateway-channel', String(outcome.channel.id));
    if (outcome.attempts > 1) headers.set('x-gateway-attempts', String(outcome.attempts));

    // 用量在响应体读完后才能确定，因此放进 waitUntil，不阻塞响应返回
    ctx.waitUntil(
      settleUsage(env, outcome.usage, {
        requestId,
        userId,
        keyId,
        channelId,
        model,
        upstreamModel,
        latencyMs: Date.now() - started,
        statusCode: outcome.response.status,
        stream,
        ip,
        ua,
        touchKey,
        body,
      }),
    );

    return new Response(responseBody, {
      status: outcome.response.status,
      headers,
    });
  } catch (err) {
    const response = errorResponse(err);
    const status = response.status;

    if (userId != null || keyId != null || model != null) {
      ctx.waitUntil(
        recordUsage(env.DB, {
          requestId: crypto.randomUUID(),
          userId,
          keyId,
          channelId,
          model,
          upstreamModel,
          promptTokens: 0,
          completionTokens: 0,
          totalTokens: 0,
          cachedTokens: 0,
          estimated: 0,
          latencyMs: Date.now() - started,
          statusCode: status,
          stream,
          touchKey,
          error: err instanceof Error ? err.message.slice(0, 500) : String(err).slice(0, 500),
          ip,
          ua,
        }).catch(() => undefined),
      );
    }
    return response;
  }
}

/**
 * Chat Completions 端点的渠道路由。
 *
 * 本网关只对外提供 OpenAI chat 协议，因此不管渠道后台声明了什么能力
 * （capabilities 字段仅作排序偏好与展示），一律把请求原样转发到上游 chat 端点。
 */
function chatRoute(endpoint: string): (ctx: RouteContext) => RouteTarget | null {
  return (ctx) => ({ endpoint, body: ctx.body, injectUsage: true });
}

interface SettleContext {
  requestId: string;
  userId: number | null;
  keyId: number | null;
  channelId: number | null;
  model: string;
  upstreamModel: string;
  latencyMs: number;
  statusCode: number;
  stream: number;
  ip: string;
  ua: string;
  touchKey: boolean;
  body: Record<string, unknown>;
}

async function settleUsage(
  env: Env,
  usagePromise: Promise<{ usage: TokenUsage; error: string | null }>,
  c: SettleContext,
): Promise<void> {
  let usage: TokenUsage;
  let error: string | null = null;
  try {
    const settled = await usagePromise;
    usage = settled.usage;
    error = settled.error;
  } catch (err) {
    usage = emptyUsage(true);
    error = err instanceof Error ? err.message : String(err);
  }

  // 上游未给出 prompt token（估算路径）时，用请求体粗估输入量，避免日志里输入量记成 0。
  // 估算路径下缓存命中量恒为 0 —— 没有上游 usage 就无从得知命中情况。
  if (usage.estimated && usage.promptTokens === 0) {
    const promptTokens = estimateTokensFromBody(c.body);
    usage = {
      ...usage,
      promptTokens,
      totalTokens: usage.completionTokens + promptTokens,
      cachedTokens: 0,
    };
  }

  const entry: UsageEntry = {
    requestId: c.requestId,
    userId: c.userId,
    keyId: c.keyId,
    channelId: c.channelId,
    model: c.model,
    upstreamModel: c.upstreamModel,
    promptTokens: usage.promptTokens,
    completionTokens: usage.completionTokens,
    totalTokens: usage.totalTokens,
    cachedTokens: usage.cachedTokens,
    estimated: usage.estimated ? 1 : 0,
    latencyMs: c.latencyMs,
    statusCode: c.statusCode,
    stream: c.stream,
    error,
    ip: c.ip,
    ua: c.ua,
    touchKey: c.touchKey,
  };

  await recordUsage(env.DB, entry).catch(() => undefined);
}
