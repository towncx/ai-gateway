/**
 * 上游适配与渠道调度。
 *
 * 只实现 OpenAI 兼容协议（/chat/completions、/embeddings、/models）：绝大多数
 * 平台（OpenAI、DeepSeek、Groq、OpenRouter、硅基流动、Together、Moonshot 等）
 * 都提供该协议，因此一个适配器即可覆盖。
 *
 * 调度规则：
 *   * 候选 = 有该模型映射的渠道 ∪ 开启 allow_all_models 的渠道
 *   * 按 priority 降序分组；组内按 base_url 聚成地址池，用平滑加权轮询（SWRR）
 *     轮转地址与渠道，并对 429 / 超时 / 5xx 做进程内软降权
 *   * 命中 4xx 客户端错误直接回传；网络错误与 429/5xx/404 换下一个渠道重试
 *   * 429（瞬时资源池限流）不首次冷却、不计熔断，只软降权；按天配额耗尽才长冷却
 *   * 网络超时与 5xx 首次失败即短冷却 30s；连续失败 3 次进入指数退避熔断，
 *     避免持续打挂掉的渠道
 *
 * 超时语义：渠道的 timeout_ms 是「等待响应头」的上限，以及流式响应中「两次数据之间」
 * 的空闲上限，**不是**请求总时长 —— 上限卡总时长会把长流式输出拦腰截断（断流）。
 */

import {
  emptyUsage,
  estimateTokens,
  extractTextFromCompletion,
  extractUsage,
  newTally,
  tallyChars,
  tokensOfTally,
  type TokenUsage,
} from './billing.js';
import { encryptionKey } from './bootstrap.js';
import { decryptSecret } from './crypto.js';
import { all } from './db.js';
import { ApiError, clientClosed, upstreamError } from './errors.js';
import type { ChannelRow, Env } from '../types.js';

/**
 * 用量旁路保留的 SSE 文本上限（字符）。
 *
 * 只用于「上游没返回 usage」时的兜底估算，而 usage 块永远在流的末尾，因此超出后
 * 保留末尾即可。上限取 100 万字符 —— 单次回答的 token 上限换算过来也到不了这个量级。
 */
const MAX_RETAIN_CHARS = 1_000_000;

/** 从原始 SSE 文本里提取 content / reasoning_content 的值（估算兜底用） */
const CONTENT_RE = /"(?:reasoning_)?content":"((?:[^"\\]|\\.)*)"/g;

/**
 * 取出包含指定下标的 SSE 行负载（`data: ` 之后的部分）。
 *
 * 保留文本可能从中间截断，此时行首不再以 `data:` 开头，返回 null 由调用方兜底。
 */
function linePayloadAt(text: string, at: number): string | null {
  const start = text.lastIndexOf('\n', at) + 1;
  let end = text.indexOf('\n', at);
  if (end === -1) end = text.length;
  const line = text.slice(start, end).trim();
  if (!line.startsWith('data:')) return null;
  const payload = line.slice(5).trim();
  return payload === '' || payload === '[DONE]' ? null : payload;
}

/** 触发熔断所需连续失败次数 */
const BREAKER_THRESHOLD = 3;
const BREAKER_BASE_MS = 60_000;
const BREAKER_MAX_MS = 10 * 60_000;
/** 网络超时 / 5xx 等瞬时故障：首次即短冷却，不等连续失败 3 次 */
export const TRANSIENT_COOLDOWN_MS = 30_000;

export interface ChannelCandidate {
  channel: ChannelRow;
  upstreamModel: string;
}

/**
 * 渠道尝试失败，但已经完成故障记录 / 跳过归因。
 *
 * 只用来把真实原因带回 proxyRequest 汇总到 502 错误里，调用方不要重复 markChannelFailure。
 */
class ChannelAttemptFailed extends Error {
  /** 失败分类（rate_limit / daily_quota / channel_auth / upstream / model_missing），供调用方决定是否跳过同地址渠道 */
  readonly kind: string;

  constructor(reason: string, kind = 'upstream') {
    super(reason);
    this.kind = kind;
  }
}

/** 同源渠道去重用的地址键：忽略尾斜杠与大小写 */
function baseUrlKey(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, '').toLowerCase();
}

// ---------------------------------------------------------------- 健康反馈（进程内）

interface ChannelHealth {
  /** 有效权重系数：0.15 ~ 1，429 / 超时 / 5xx 时下降，成功后逐步回升 */
  factor: number;
  /** 最近一次软失败时间，用于随时间自然恢复 */
  lastFailAt: number;
  /** 平滑加权轮询（SWRR）的当前权重 */
  current: number;
}

const HEALTH_MIN = 0.15;
/** 软失败后静默这么久才开始随时间恢复 */
const HEALTH_DECAY_MS = 30_000;
/** 随时间恢复到 1 所需的时间（再过 60 秒完全恢复） */
const HEALTH_RECOVER_MS = 60_000;

const health = new Map<number, ChannelHealth>();
/** 按 base_url 分组的 SWRR 当前权重：同地址渠道共享一份上游配额，先轮地址再轮渠道 */
const urlCurrent = new Map<string, number>();

function healthOf(id: number): ChannelHealth {
  let h = health.get(id);
  if (!h) {
    h = { factor: 1, lastFailAt: 0, current: 0 };
    health.set(id, h);
  }
  return h;
}

/** 有效权重系数：超过静默期后随时间线性恢复，避免一次 429 永久压低渠道 */
function healthFactor(id: number, now: number): number {
  const h = health.get(id);
  if (!h || h.lastFailAt === 0) return 1;
  const elapsed = now - h.lastFailAt;
  if (elapsed <= HEALTH_DECAY_MS) return h.factor;
  return Math.min(1, h.factor + (elapsed - HEALTH_DECAY_MS) / HEALTH_RECOVER_MS);
}

/**
 * 记录一次请求结果，只改 Worker 进程内状态，不写 D1。
 *
 * 429 是「这一刻打得太猛」，不是「渠道坏了」：只降权、不冷却、不计熔断。
 * 多次 429 会让渠道权重逐步降到 15%，健康渠道自动承接流量；请求恢复后回升。
 */
export function noteChannelHealth(
  channelId: number,
  outcome: 'success' | 'rate_limit' | 'upstream',
  now = Date.now(),
): void {
  const h = healthOf(channelId);
  if (outcome === 'success') {
    h.factor = Math.min(1, h.factor + 0.2);
    h.lastFailAt = 0;
  } else {
    h.factor = Math.max(HEALTH_MIN, h.factor * (outcome === 'rate_limit' ? 0.35 : 0.6));
    h.lastFailAt = now;
  }
  // 渠道被删除后状态可能残留，超过上限时顺手清理长期未活动的条目
  if (health.size > 500) {
    for (const [id, entry] of health) {
      if (id !== channelId && now - entry.lastFailAt > 10 * 60_000) health.delete(id);
    }
  }
}

function effectiveWeight(c: ChannelCandidate, now: number): number {
  return Math.max(1, c.channel.weight) * healthFactor(c.channel.id, now);
}

// ---------------------------------------------------------------- 渠道选择

/**
 * 选渠道：从启用、未冷却、能服务该模型的渠道里，按 priority 分组后做平滑加权轮转。
 *
 * 能力声明（channels.capabilities）不参与筛选或排序 —— 本网关只对外提供
 * OpenAI chat，一切请求都原样转发到上游 chat 端点，capabilities 仅作后台展示字段。
 */
export async function selectChannels(
  env: Env,
  model: string,
): Promise<ChannelCandidate[]> {
  const now = Date.now();
  // 一次 JOIN 同时拿到渠道与映射模型名：候选在 SQL 里就筛掉，避免两次 D1 往返和
  // 把整张 channels 表（含加密后的密钥串）读进 Worker。
  const rows = await all<ChannelRow & { upstream_model: string | null }>(
    env.DB.prepare(
      `SELECT c.*, m.upstream_model
        FROM channels c
        LEFT JOIN channel_models m ON m.channel_id = c.id AND m.model = ?
        WHERE c.status = 'enabled'
          AND (c.cooldown_until = 0 OR c.cooldown_until <= ?)
          AND (c.allow_all_models = 1 OR m.channel_id IS NOT NULL)
        ORDER BY c.priority DESC, c.id ASC`,
    ).bind(model, now),
  );
  if (rows.length === 0) return [];

  const candidates: ChannelCandidate[] = rows.map((row) => ({
    channel: row,
    // 未登记的模型名原样透传，便于临时接入新模型
    upstreamModel: row.upstream_model || model,
  }));

  const byPriority = new Map<number, ChannelCandidate[]>();
  for (const c of candidates) {
    const list = byPriority.get(c.channel.priority);
    if (list) list.push(c);
    else byPriority.set(c.channel.priority, [c]);
  }

  const ordered: ChannelCandidate[] = [];
  for (const priority of [...byPriority.keys()].sort((a, b) => b - a)) {
    ordered.push(...smoothOrder(byPriority.get(priority) as ChannelCandidate[], now));
  }
  return ordered;
}

/**
 * 组内平滑加权排序。
 *
 * 同 base_url 的多个渠道共享同一份上游配额（TPM/RPM），把它们聚成一个地址池，
 * 先按有效权重之和在地址池间做 SWRR，再在池内做 SWRR；最终顺序是「各地址首选渠道
 * 交错在前，同地址冗余 Key 在后」。这样既能按权重均匀分摊流量、避免纯随机扎堆，
 * failover 时也会优先换到不同上游地址，而不是反复撞同一个资源池。
 */
function smoothOrder(items: ChannelCandidate[], now: number): ChannelCandidate[] {
  if (items.length <= 1) return items;

  const urlGroups = new Map<string, ChannelCandidate[]>();
  for (const c of items) {
    const key = baseUrlKey(c.channel.base_url);
    const list = urlGroups.get(key);
    if (list) list.push(c);
    else urlGroups.set(key, [c]);
  }
  if (urlGroups.size === 1) return smoothChannelOrder(items, now);

  type UrlGroup = { key: string; items: ChannelCandidate[]; weight: number; current: number };
  const groups: UrlGroup[] = [];
  for (const [key, list] of urlGroups) {
    const weight = list.reduce((sum, c) => sum + effectiveWeight(c, now), 0);
    groups.push({ key, items: list, weight, current: (urlCurrent.get(key) ?? 0) + weight });
  }
  const total = groups.reduce((sum, g) => sum + g.weight, 0);

  let best = 0;
  for (let i = 1; i < groups.length; i++) {
    if ((groups[i] as UrlGroup).current > (groups[best] as UrlGroup).current) best = i;
  }
  (groups[best] as UrlGroup).current -= total;
  for (const g of groups) urlCurrent.set(g.key, g.current);

  const picked = groups[best] as UrlGroup;
  const rest = groups.filter((_, i) => i !== best).sort((a, b) => b.current - a.current);
  const orderedByGroup = [picked, ...rest].map((g) => smoothChannelOrder(g.items, now));
  const heads = orderedByGroup.map((list) => list[0] as ChannelCandidate);
  const tails = orderedByGroup.flatMap((list) => list.slice(1));
  return [...heads, ...tails];
}

/** 同地址渠道内按 SWRR 选打头的一个，其余按有效权重排在后面作为 Key 冗余 */
function smoothChannelOrder(items: ChannelCandidate[], now: number): ChannelCandidate[] {
  if (items.length <= 1) return items;
  let total = 0;
  let best = 0;
  let bestCurrent = -Infinity;
  for (let i = 0; i < items.length; i++) {
    const c = items[i] as ChannelCandidate;
    const w = effectiveWeight(c, now);
    total += w;
    const current = healthOf(c.channel.id).current + w;
    healthOf(c.channel.id).current = current;
    if (current > bestCurrent) {
      bestCurrent = current;
      best = i;
    }
  }
  healthOf((items[best] as ChannelCandidate).channel.id).current = bestCurrent - total;
  const rest = items
    .filter((_, i) => i !== best)
    .sort((a, b) => effectiveWeight(b, now) - effectiveWeight(a, now));
  return [items[best] as ChannelCandidate, ...rest];
}

// ---------------------------------------------------------------- URL 与请求构造

/**
 * 拼接上游 URL。
 *
 * base_url 若只填了主机（无路径），自动补 `/v1`——OpenAI、DeepSeek、硅基流动等
 * 均接受该形式；若已包含路径前缀（如 `https://api.groq.com/openai/v1`）则原样使用。
 */
export function buildUpstreamUrl(baseUrl: string, endpoint: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '');
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw upstreamError(`渠道 base_url 不是合法 URL: ${baseUrl}`);
  }
  const path = url.pathname.replace(/\/+$/, '');
  url.pathname = path === '' ? `/v1${endpoint}` : `${path}${endpoint}`;
  url.search = '';
  url.hash = '';
  return url.toString();
}

function parseExtraHeaders(raw: string): Record<string, string> {
  if (!raw || raw.trim() === '') return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'string') out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

/**
 * 不应由用户配置转发的逐跳请求头。
 *
 * 这些头描述的是「这一段连接」而非请求本身，透传会破坏 fetch 自身构造的请求
 * （例如 content-length 与实际 body 不符、transfer-encoding 冲突）。
 */
const HOP_BY_HOP = new Set([
  'host',
  'connection',
  'content-length',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

/** 由网关自行决定、不允许渠道配置覆盖的头 */
const RESERVED_HEADERS = new Set(['content-type', 'accept']);

/** 过滤渠道附加头：去掉逐跳头与网关保留头 */
function sanitizeExtraHeaders(raw: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    const lower = key.toLowerCase();
    if (HOP_BY_HOP.has(lower) || RESERVED_HEADERS.has(lower)) continue;
    out[key] = value;
  }
  return out;
}

/**
 * 构造上游请求头。
 *
 * 默认是 OpenAI 风格 `Authorization: Bearer <key>`；Anthropic 原生渠道要用
 * `x-api-key`，并附带 `anthropic-version`（缺省 2023-06-01，渠道附加头可覆盖）。
 */
async function buildUpstreamHeaders(
  channel: ChannelRow,
  env: Env,
  target?: { auth?: 'bearer' | 'x-api-key'; headers?: Record<string, string> },
): Promise<Record<string, string>> {
  let apiKey: string;
  try {
    apiKey = await decryptSecret(channel.api_key_enc, encryptionKey(env));
  } catch {
    throw upstreamError(`渠道「${channel.name}」的密钥无法解密，请重新保存该渠道的 API Key`);
  }

  // 附加头放在前面，因此无法覆盖 authorization —— 认证方式由渠道密钥决定。
  // 需要非 Bearer 认证的平台上，可通过附加头额外补充（如 Azure 的 api-key）。
  const headers: Record<string, string> = {
    ...sanitizeExtraHeaders(parseExtraHeaders(channel.extra_headers)),
    ...(target?.headers ?? {}),
  };
  headers['content-type'] = 'application/json';
  headers.accept = 'application/json';

  if (target?.auth === 'x-api-key') {
    headers['x-api-key'] = apiKey;
    const lower = new Set(Object.keys(headers).map((k) => k.toLowerCase()));
    if (!lower.has('anthropic-version')) headers['anthropic-version'] = '2023-06-01';
  } else {
    headers.authorization = `Bearer ${apiKey}`;
  }
  return headers;
}

// ---------------------------------------------------------------- 渠道探测

export type ProbeReason =
  | 'ok'
  | 'no_models_endpoint'
  | 'auth_failed'
  | 'forbidden'
  | 'bad_status'
  | 'network_error';

export interface ProbeResult {
  ok: boolean;
  status: number;
  latency_ms: number;
  models: string[];
  /** 模型数超过上限被截断 */
  truncated: boolean;
  reason: ProbeReason;
  message: string;
  /** 针对常见 CDN / 网关错误码的排查提示（仅失败时给出） */
  hint?: string;
}

/**
 * 把 CDN / 网关的错误码翻译成人能看懂的排查方向。
 *
 * 525/526 这类错误**不是本网关的问题**：它们是上游 CDN 与上游源站之间的 TLS 握手失败，
 * 常见于国内中转站的「海外线路」——从国内直连正常，但从 Cloudflare（本网关所在网络）
 * 访问就会失败。把它讲清楚，省得用户反复怀疑自己的 Key 或地址填写。
 */
export function upstreamErrorHint(status: number): string | undefined {
  switch (status) {
    case 525:
    case 526:
      return '这是上游 CDN 与它自己源站之间的 TLS 握手失败，问题在上游侧，与本网关和你的 Key 无关。国内中转站常见于「海外线路未配好」：从国内直连正常、从 Cloudflare 访问就报 525。请联系上游修复回源证书，或换一个能直连的地址。';
    case 521:
    case 522:
    case 523:
    case 524:
      return '上游 CDN 连不上自己的源站或源站超时（52x），问题在上游侧，稍后重试或联系上游。';
    case 520:
      return '上游返回了未知错误（520），通常是其源站异常或返回了非标准响应。';
    case 502:
    case 503:
    case 504:
      return '上游暂时不可用，稍后重试；若持续失败请确认该平台是否在维护。';
    default:
      return undefined;
  }
}

/** 探测结果里最多返回的模型数，避免超大列表拖垮界面 */
const PROBE_MODEL_LIMIT = 1000;

/**
 * 探测上游：调用 /models 验证地址与密钥，并返回可用模型名。
 *
 * 用于「新增渠道」时的即时校验——地址或密钥写错会立刻反馈，
 * 而不是等到真正转发请求时才失败。
 */
export async function probeModels(
  baseUrl: string,
  apiKey: string,
  extraHeaders: Record<string, string> = {},
  timeoutMs = 20_000,
): Promise<ProbeResult> {
  const started = Date.now();
  const base = { status: 0, latency_ms: 0, models: [] as string[], truncated: false };

  let url: string;
  try {
    url = buildUpstreamUrl(baseUrl, '/models');
  } catch (err) {
    return {
      ...base,
      ok: false,
      reason: 'network_error',
      message: err instanceof Error ? err.message : String(err),
    };
  }

  let res: Response;
  try {
    res = await fetch(url, {
      method: 'GET',
      headers: {
        ...sanitizeExtraHeaders(extraHeaders),
        accept: 'application/json',
        authorization: `Bearer ${apiKey}`,
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const aborted = err instanceof Error && err.name === 'TimeoutError';
    return {
      ...base,
      latency_ms: Date.now() - started,
      ok: false,
      reason: 'network_error',
      message: aborted
        ? `连接超时（${timeoutMs}ms），请检查地址是否可达`
        : `网络错误：${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const latency = Date.now() - started;
  const text = await res.text().catch(() => '');

  if (res.status === 401) {
    return {
      ...base,
      status: res.status,
      latency_ms: latency,
      ok: false,
      reason: 'auth_failed',
      message: '密钥被拒绝（401）：请确认 API Key 是否正确，以及与所选地域是否匹配',
    };
  }
  if (res.status === 403) {
    return {
      ...base,
      status: res.status,
      latency_ms: latency,
      ok: false,
      reason: 'forbidden',
      message: `访问被拒绝（403）：${text.slice(0, 200)}`,
    };
  }
  if (res.status === 404 || res.status === 405) {
    return {
      ...base,
      status: res.status,
      latency_ms: latency,
      ok: false,
      reason: 'no_models_endpoint',
      message: `该上游未提供 /v1/models 接口（HTTP ${res.status}）。地址与密钥可能正确，请手动填写模型映射。`,
    };
  }
  if (!res.ok) {
    return {
      ...base,
      status: res.status,
      latency_ms: latency,
      ok: false,
      reason: 'bad_status',
      message: `HTTP ${res.status}：${text.slice(0, 300)}`,
      hint: upstreamErrorHint(res.status),
    };
  }

  let parsed: Record<string, unknown> | null = null;
  try {
    parsed = JSON.parse(text) as Record<string, unknown>;
  } catch {
    parsed = null;
  }
  if (!parsed) {
    return {
      ...base,
      status: res.status,
      latency_ms: latency,
      ok: false,
      reason: 'bad_status',
      message: '返回内容不是合法 JSON，请确认 Base URL 指向的是 OpenAI 兼容接口',
    };
  }

  // 兼容两种常见结构：{data:[{id}]} 与 {models:[{name}]}
  const rawList = Array.isArray(parsed.data)
    ? parsed.data
    : Array.isArray(parsed.models)
      ? parsed.models
      : [];

  const seen = new Set<string>();
  const models: string[] = [];
  for (const item of rawList) {
    let id: unknown;
    if (typeof item === 'string') id = item;
    else if (item && typeof item === 'object') {
      const o = item as Record<string, unknown>;
      id = o.id ?? o.name ?? o.model;
    }
    if (typeof id !== 'string') continue;
    const name = id.trim();
    if (name === '' || seen.has(name)) continue;
    seen.add(name);
    models.push(name);
  }
  models.sort((a, b) => a.localeCompare(b));
  const truncated = models.length > PROBE_MODEL_LIMIT;

  return {
    ok: true,
    status: res.status,
    latency_ms: latency,
    models: truncated ? models.slice(0, PROBE_MODEL_LIMIT) : models,
    truncated,
    reason: 'ok',
    message: models.length === 0 ? '连接正常，但上游未返回任何模型' : `连接正常，可用模型 ${models.length} 个`,
  };
}

// ---------------------------------------------------------------- 熔断与健康

function cooldownFor(failCount: number): number {
  const exponent = Math.max(0, failCount - BREAKER_THRESHOLD);
  return Math.min(BREAKER_BASE_MS * 2 ** exponent, BREAKER_MAX_MS);
}

/** 鉴权失效 / 欠费 / 账号被停用：换渠道，并冷却较长时间 */
export const AUTH_COOLDOWN_MS = 6 * 3600_000;
/** 按天配额耗尽：当天基本不会恢复，冷却同样要长，否则会反复撞墙 */
export const DAILY_QUOTA_COOLDOWN_MS = 6 * 3600_000;
/**
 * 普通 429 限流（瞬时资源池 TPM/RPM 耗尽）：首次不冷却、不计熔断，只做进程内软降权。
 * 一次 429 就把渠道摘掉几分钟会把可用渠道迅速清零，是此前「瞎报 429 / 502」的根源。
 */
export const RATE_LIMIT_COOLDOWN_MS = 0;

/**
 * 渠道级故障的特征文案（跨平台，含中文平台）。
 *
 * 只匹配「明确指向渠道密钥 / 账户 / 欠费」的组合词，不再收 `unauthor`、
 * `authentication`、`quota` 这类裸词 —— 普通 400 参数错误里经常出现它们，
 * 一旦命中就会被误冷却 2 分钟到 6 小时，进而造成大面积「没有可用渠道」。
 */
const AUTH_FAIL_RE =
  /invalid[_\s-]*(api[_\s-]?key|access[_\s-]?token|credential|secret)|(api[_\s-]?key|access[_\s-]?token|credential)[^\n]{0,40}(not valid|invalid|incorrect|expired|revoked|disabled|missing)|unauthorized[^\n]{0,40}(api[_\s-]?key|token|credential|access)|authentication[_\s-]*(failed|error|invalid)|insufficient[_\s-]*(balance|credit|funds)|arrearage|overdue|account[^\n]{0,30}(suspend|disabled|not in good standing)|欠费|余额不足|账户[^\n]{0,20}(停用|冻结|禁用|异常)|(api[_\s-]?key|密钥)[^\n]{0,20}(无效|错误|失效|过期)|鉴权失败|认证失败/i;
/** 限流 / 渠道级配额：不收裸 `quota`，避免「上下文/token 配额」被当成渠道限流 */
const QUOTA_RE =
  /rate[_\s-]?limit|too many requests|throttl|requests? per (minute|second|hour|day)|insufficient[_\s-]?quota|quota[_\s-]*(exceeded|depleted|exhausted)|resource[_\s-]?exhausted|触发限流|请求过于频繁|请求过快|频率超限|配额(耗尽|不足)/i;
/** 400 里属于调用方参数 / 上下文超限的文案，即便带 quota 也不该冷却渠道 */
const CALLER_LIMIT_RE = /context|max[_\s-]?tokens|prompt|\btoken\b|length|too long|input|output|上下文|长度|超长/i;
/** 按天（而非按分钟）的配额 */
const DAILY_QUOTA_RE = /per[\s-]?day|daily|\bRPD\b|requests? per day|每天|每日|按天|当天/i;

export type UpstreamVerdict =
  /** 渠道自身的问题：换下一个渠道，并按 cooldownMs 冷却 */
  | { action: 'failover'; cooldownMs: number; kind: string }
  /** 调用方的问题（参数错误等）：原样回传，换渠道也会失败 */
  | { action: 'return'; kind: string };

/**
 * 判定上游错误该「换渠道」还是「回传给调用方」。
 *
 * 关键区别：`400 参数非法`是调用方的问题，换渠道必然重复失败；而
 * `401/403/402、欠费、账号停用`是**渠道**的问题 —— 以前这类错误被原样回传给客户端，
 * 客户端看到自己网关返回 401，会以为是自己的下游 Key 错了，实际上那个渠道的上游 Key
 * 已经失效；多渠道路由时还会让一部分请求白白打在一个死渠道上。
 *
 * 响应体比状态码更权威：不少平台（DeepSeek、智谱等）用 400/402 表示「余额不足」。
 */
export function classifyUpstreamError(status: number, body: string): UpstreamVerdict {
  const text = (body || '').slice(0, 2000);

  // 硬状态码优先：不被响应体里的宽泛文案带偏（例如 500 正文中提到 authentication）
  if (status === 401 || status === 403 || status === 402) {
    return { action: 'failover', cooldownMs: AUTH_COOLDOWN_MS, kind: 'channel_auth' };
  }
  if (status === 429) {
    const daily = DAILY_QUOTA_RE.test(text);
    return {
      action: 'failover',
      cooldownMs: daily ? DAILY_QUOTA_COOLDOWN_MS : RATE_LIMIT_COOLDOWN_MS,
      kind: daily ? 'daily_quota' : 'rate_limit',
    };
  }
  // 模型不存在（404）只换渠道，不计入渠道熔断、不冷却；请求超时 / 上游 5xx 首次即短冷却
  if (status === 404) {
    return { action: 'failover', cooldownMs: 0, kind: 'model_missing' };
  }
  if (status === 408 || status >= 500) {
    return { action: 'failover', cooldownMs: TRANSIENT_COOLDOWN_MS, kind: 'upstream' };
  }
  // 其余 4xx：只有明确指向渠道账号或限流时才冷却，否则一律视作调用方问题原样回传
  if (status >= 400 && status < 500) {
    if (AUTH_FAIL_RE.test(text)) {
      return { action: 'failover', cooldownMs: AUTH_COOLDOWN_MS, kind: 'channel_auth' };
    }
    if (QUOTA_RE.test(text) && !CALLER_LIMIT_RE.test(text)) {
      const daily = DAILY_QUOTA_RE.test(text);
      return {
        action: 'failover',
        cooldownMs: daily ? DAILY_QUOTA_COOLDOWN_MS : RATE_LIMIT_COOLDOWN_MS,
        kind: daily ? 'daily_quota' : 'rate_limit',
      };
    }
  }
  return { action: 'return', kind: 'caller' };
}

/**
 * 记一次渠道硬故障（鉴权失效、欠费、按天配额耗尽、5xx / 超时）。
 *
 * `minCooldownMs` 用于「第一次出现就该摘掉」的确定性故障；瞬时 429 不走这里。
 * cooldown_until 取 MAX，避免一次短冷却把正在进行的长冷却提前解除。
 */
async function markChannelFailure(
  env: Env,
  channel: ChannelRow,
  error: string,
  minCooldownMs = 0,
): Promise<void> {
  const failCount = channel.fail_count + 1;
  const backoff = failCount >= BREAKER_THRESHOLD ? cooldownFor(failCount) : 0;
  const cooldownMs = Math.max(backoff, minCooldownMs);
  const cooldown = cooldownMs > 0 ? Date.now() + cooldownMs : 0;
  // 必须用 SQL 自增：并发失败时各自写回「读到的值 + 1」会互相覆盖，计数到不了熔断阈值。
  // 退避档位仍按读到的次数估算，并发下最多偏一档
  await env.DB.prepare(
    `UPDATE channels SET fail_count = fail_count + 1,
      cooldown_until = MAX(cooldown_until, ?), last_error = ?, updated_at = ?
      WHERE id = ?`,
  )
    .bind(cooldown, error.slice(0, 500), Date.now(), channel.id)
    .run()
    .catch(() => undefined);
}

/**
 * 记录软失败：不算渠道故障，不动 fail_count / cooldown_until，只刷新 last_error。
 *
 * - model_missing（404）：某一个模型的映射错了或上游下线了该模型，渠道本身没坏；
 * - rate_limit（429）：资源池瞬时限流，只做进程内降权，让健康渠道自动承接流量。
 */
async function recordChannelSoftFailure(
  env: Env,
  channel: ChannelRow,
  error: string,
  outcome: 'model_missing' | 'rate_limit',
): Promise<void> {
  if (outcome === 'rate_limit') noteChannelHealth(channel.id, 'rate_limit');
  await env.DB.prepare(
    `UPDATE channels SET last_error = ?, updated_at = ? WHERE id = ?`,
  )
    .bind(error.slice(0, 500), Date.now(), channel.id)
    .run()
    .catch(() => undefined);
}

async function markChannelSuccess(env: Env, channel: ChannelRow): Promise<void> {
  noteChannelHealth(channel.id, 'success');
  if (channel.fail_count === 0 && channel.cooldown_until === 0) return;
  await env.DB.prepare(
    `UPDATE channels SET fail_count = 0, cooldown_until = 0, last_ok_at = ?, updated_at = ?
      WHERE id = ?`,
  )
    .bind(Date.now(), Date.now(), channel.id)
    .run()
    .catch(() => undefined);
}

// ---------------------------------------------------------------- 代理

export interface ProxyOptions {
  /** 已解析的请求体，model 字段会被改写为上游模型名 */
  body: Record<string, unknown>;
  /** 下游请求的模型名 */
  model: string;
  endpoint: string;
  stream: boolean;
  signal?: AbortSignal;
  /**
   * 上游端点解析器：返回实际要打的路径与对应的请求体。
   *
   * 本网关只对外提供 OpenAI chat：`route` 把请求原样转发到上游 chat 端点
   * （见 routes/openai.ts 的 chatRoute），不再做 Responses / Anthropic 协议
   * 翻译，也不会因为能力声明而换协议或降级。
   */
  route?: (ctx: RouteContext) => RouteTarget | null;
}

export interface RouteContext {
  channel: ChannelRow;
  /** 下游请求的模型名 */
  model: string;
  /** 该渠道映射到的上游模型名 */
  upstreamModel: string;
  endpoint: string;
  stream: boolean;
  body: Record<string, unknown>;
}

export interface RouteTarget {
  endpoint: string;
  body: Record<string, unknown>;
  /** 是否要求上游在流式响应里带 usage（chat 协议需要显式 stream_options） */
  injectUsage?: boolean;
  /** 上游没有该端点（404/405）时静默换渠道，不记渠道故障 */
  fallbackOnMissingEndpoint?: boolean;
  /** 认证头形态：默认 Bearer；Anthropic 原生端点用 x-api-key */
  auth?: 'bearer' | 'x-api-key';
  /** 该端点专属的附加请求头（如 anthropic-version），会覆盖渠道附加头 */
  headers?: Record<string, string>;
  /**
   * 该渠道不认这次请求的形态时，换下一个渠道并给出「缺什么」，而不是回 4xx。
   *
   * 与 fallbackOnMissingEndpoint 的区别：那个只认 404/405；这个由 provider 自己判定
   * 上游体的错误是不是「协议/端点不对」，是则整轮请求换渠道重投。
   */
  failover?: (status: number, body: string) => string | null;
}

export interface ProxyOutcome {
  response: Response;
  /** 响应体读取完毕后 resolve 的用量信息 */
  usage: Promise<{ usage: TokenUsage; error: string | null }>;
  channel: ChannelRow;
  upstreamModel: string;
  attempts: number;
  /** 实际打到的上游端点（翻译层据此判断要不要反向转换） */
  endpoint: string;
  /**
   * 降级链：被跳过的渠道与原因。
   *
   * 只用于错误提示。整轮失败时能把「哪个渠道因为什么不接」原样带出来，
   * 不再只有一句「没有可用渠道」。
   */
  skipped?: string[];
}

export async function proxyRequest(env: Env, opts: ProxyOptions): Promise<ProxyOutcome> {
  const candidates = await selectChannels(env, opts.model);
  if (candidates.length === 0) {
    throw upstreamError(`没有可用渠道支持模型「${opts.model}」，请检查渠道配置与模型映射`);
  }

  const errors: string[] = [];
  // 被跳过的渠道（不认这个协议 / 明确让换别的端点）单独记一份，错误提示要用
  const skipped: string[] = [];
  // 因上游 429（尤其是共享资源池 TPM/RPM 耗尽）失败过的 base_url：
  // 同地址的其他渠道共享同一个上游配额，再打一遍只会继续消耗配额并把多余渠道一起冷却
  const rateLimitedUrls = new Set<string>();
  let attempts = 0;
  // 失败切换时同一份请求体不必反复序列化。键只取「端点 + 上游模型名 + 是否注入 usage」，
  // 其余字段都来自不可变的 opts.body
  const bodyCache = new Map<string, string>();

  for (const { channel, upstreamModel } of candidates) {
    // 客户端已经走了，没必要再试其他渠道
    if (opts.signal?.aborted) throw clientClosed();

    const baseKey = baseUrlKey(channel.base_url);
    if (rateLimitedUrls.has(baseKey)) {
      skipped.push(`${channel.name}（同地址渠道已触发上游限流，跳过）`);
      continue;
    }

    attempts++;
    try {
      const result = await attemptChannel(env, channel, upstreamModel, opts, bodyCache, skipped);
      if (result) {
        await markChannelSuccess(env, channel);
        return { ...result, channel, upstreamModel, attempts, skipped };
      }
      // null = 静默跳过（原因已记入 skipped，比如渠道没有该端点或协议不匹配）
    } catch (err) {
      if (err instanceof ApiError) throw err;
      const message = err instanceof Error ? err.message : String(err);
      errors.push(`${channel.name}: ${message}`);
      // ChannelAttemptFailed 已由 attemptChannel 记过故障或判定为协议跳过，不重复写库
      if (!(err instanceof ChannelAttemptFailed)) {
        await markChannelFailure(env, channel, message);
      } else if (err.kind === 'rate_limit' || err.kind === 'daily_quota') {
        rateLimitedUrls.add(baseKey);
      }
    }
  }

  const detail = errors.join('; ') || '未知错误';
  const extra = skipped.length > 0 ? `；不接这次请求的渠道：${skipped.join('; ')}` : '';
  const hint = proxyFailureHint(errors);
  throw upstreamError(`所有渠道均请求失败（尝试 ${attempts} 个渠道）：${detail}${extra}${hint}`, 502);
}

/** 按实际失败形态给一条可执行的排查提示，避免只堆状态码 */
function proxyFailureHint(errors: string[]): string {
  const hints: string[] = [];
  if (errors.some((e) => /HTTP 404\b/.test(e))) {
    hints.push(
      '上游普遍报「模型不存在」：请核对渠道的模型映射 upstream_model 是否与上游 /v1/models 的 ID 完全一致（含大小写、日期后缀），或补齐映射后关闭「允许未登记的模型直接透传」，避免把下游别名原样发给上游。',
    );
  }
  if (errors.some((e) => /HTTP 429\b/.test(e))) {
    hints.push(
      '上游返回 429（限流 / 资源池配额耗尽）：多个渠道指向同一上游地址时共享同一份配额，重复建渠道不会增加上限；请降低并发、错开大上下文请求，或把渠道分散到不同上游资源池。',
    );
  }
  for (const code of [525, 526, 522, 521, 523, 524, 520]) {
    if (errors.some((e) => e.includes(`HTTP ${code}:`))) {
      const text = upstreamErrorHint(code);
      if (text) hints.push(text);
      break;
    }
  }
  return hints.length > 0 ? `\n提示：${hints.join('\n提示：')}` : '';
}

async function attemptChannel(
  env: Env,
  channel: ChannelRow,
  upstreamModel: string,
  opts: ProxyOptions,
  bodyCache: Map<string, string>,
  skipped: string[],
): Promise<Omit<ProxyOutcome, 'channel' | 'upstreamModel' | 'attempts'> | null> {
  // 端点与请求体由调用方（或路由解析器）决定：本网关只对外提供 OpenAI chat，
  // 一律原样转发到上游 chat 端点，不做 Responses / Anthropic 协议翻译或降级。
  const target: RouteTarget | null = opts.route
    ? opts.route({
        channel,
        model: opts.model,
        upstreamModel,
        endpoint: opts.endpoint,
        stream: opts.stream,
        body: opts.body,
      })
    : { endpoint: opts.endpoint, body: opts.body };
  if (!target) {
    skipped.push(`${channel.name}（协议不匹配）`);
    return null;
  }

  const url = buildUpstreamUrl(channel.base_url, target.endpoint);
  const headers = await buildUpstreamHeaders(channel, env, {
    auth: target.auth,
    headers: target.headers,
  });

  const injectUsage = (target.injectUsage ?? true) && opts.stream && channel.inject_usage === 1;
  const cacheKey = `${target.endpoint}\u0000${upstreamModel}\u0000${injectUsage ? 1 : 0}`;
  let payload = bodyCache.get(cacheKey);
  if (payload === undefined) {
    const body: Record<string, unknown> = { ...target.body, model: upstreamModel };
    if (injectUsage) {
      // OpenAI 系接口默认不在流式响应里返回 usage，需显式开启才能精确统计
      const existing = body.stream_options;
      body.stream_options =
        existing && typeof existing === 'object' && !Array.isArray(existing)
          ? { include_usage: true, ...(existing as Record<string, unknown>) }
          : { include_usage: true };
    }
    payload = JSON.stringify(body);
    // 只留少量条目：几个大请求体同时驻留就是十几 MB
    if (bodyCache.size >= 4) bodyCache.clear();
    bodyCache.set(cacheKey, payload);
  }

  // 超时只用于「等待响应头」。
  //
  // 这里以前直接用 AbortSignal.timeout(channel.timeout_ms) 绑在 fetch 上，而该信号
  // 覆盖整条响应体：流式输出只要总时长超过 timeout_ms 就会被拦腰截断。此时 HTTP 200
  // 早已发给客户端，客户端只看到半截 SSE（表现为「断流」），且不会留下任何记录。
  // 改成响应头到达即解除计时，长生成由流内的空闲看门狗判断（见 streamResponse）。
  const deadline = new AbortController();
  let timedOut = false;
  const deadlineTimer = setTimeout(() => {
    timedOut = true;
    deadline.abort();
  }, channel.timeout_ms);
  const signal = opts.signal ? AbortSignal.any([opts.signal, deadline.signal]) : deadline.signal;

  let upstream: Response;
  try {
    upstream = await fetch(url, {
      method: 'POST',
      headers,
      body: payload,
      signal,
    });
  } catch (err) {
    clearTimeout(deadlineTimer);
    // 客户端断开或上游超时，两者的处理完全不同
    if (opts.signal?.aborted) throw clientClosed();
    const message = err instanceof Error ? err.message : String(err);
    const reason = timedOut
      ? `等待响应头超时（${channel.timeout_ms}ms）`
      : `网络错误: ${message}`;
    // 连接失败 / 响应头超时是确定性的瞬时故障，立刻短冷却，别让后续请求反复等满超时
    noteChannelHealth(channel.id, 'upstream');
    await markChannelFailure(env, channel, reason, TRANSIENT_COOLDOWN_MS);
    throw new ChannelAttemptFailed(reason, 'upstream');
  }
  clearTimeout(deadlineTimer);

  /**
   * 非流式路径的兜底：响应头已经拿到，但读响应体同样可能挂死。
   *
   * 流式路径不能用它 —— 那里由 streamResponse 的空闲看门狗负责，
   * 限制总时长会把长生成拦腰截断。
   */
  async function withBodyDeadline<T>(fn: () => Promise<T>): Promise<T> {
    const timer = setTimeout(() => deadline.abort(), channel.timeout_ms);
    try {
      return await fn();
    } finally {
      clearTimeout(timer);
    }
  }

  if (!upstream.ok) {
    const detail = await withBodyDeadline(() => safeText(upstream));
    // 404 时把实际发出的模型名与目标地址一并带上（URL 的 query 已被 buildUpstreamUrl 清空，
    // 不含密钥），便于区分「映射不对 / 拼错端点」与「上游 Key 无该模型权限」
    const message =
      upstream.status === 404
        ? `HTTP 404（发出模型: ${upstreamModel}，地址: ${url}）: ${detail.slice(0, 300)}`
        : `HTTP ${upstream.status}: ${detail.slice(0, 300)}`;
    const verdict = classifyUpstreamError(upstream.status, detail);

    // 路由降级：上游根本没有这个端点（404/405）时，换下一个渠道，而不是把渠道
    // 判成故障冷却掉 —— 渠道本身没坏，只是不认这个协议。
    if (target.fallbackOnMissingEndpoint && (upstream.status === 404 || upstream.status === 405)) {
      skipped.push(`${channel.name}（没有 ${target.endpoint} 端点）`);
      return null;
    }

    /*
     * provider 自判「这个渠道不认这次请求的形态」。
     *
     * 最典型的是上游只支持某一个模型协议：有的网关对不认识的端点回 400 而不是 404，
     * 原样回给调用方就成了「上游明明有这个模型、却说你模型不支持」的假故障。
     * 这里换渠道重投；一个都不剩时才把第一次的拒绝理由原样报出来。
     */
    const mismatch = target.failover?.(upstream.status, detail) ?? null;
    if (mismatch !== null) {
      skipped.push(`${channel.name}（${mismatch}）`);
      return null;
    }

    if (verdict.action === 'failover') {
      // 404 模型不存在与 429 瞬时限流都是软失败：不累计熔断、不冷却渠道，
      // 只记最近错误（429 额外在进程内降权）；真正的渠道故障才冷却换渠道。
      if (verdict.kind === 'model_missing' || verdict.kind === 'rate_limit') {
        await recordChannelSoftFailure(env, channel, message, verdict.kind);
      } else {
        if (verdict.kind === 'upstream') noteChannelHealth(channel.id, 'upstream');
        await markChannelFailure(env, channel, message, verdict.cooldownMs);
      }
      throw new ChannelAttemptFailed(message, verdict.kind);
    }

    // 调用方的问题（参数非法等）直接回传，避免在多个渠道上重复触发同样的失败
    throw new ApiError(
      upstream.status,
      `上游渠道「${channel.name}」返回错误：${detail.slice(0, 500)}`,
      'invalid_request_error',
      'upstream_rejected',
    );
  }

  if (opts.stream) {
    // 空闲看门狗沿用渠道的 timeout_ms：含义从「总时长」变成「多久没有数据」
    return streamResponse(upstream, channel.timeout_ms, target.endpoint, (reason) => {
      noteChannelHealth(channel.id, 'upstream');
      void markChannelFailure(env, channel, reason, TRANSIENT_COOLDOWN_MS);
    });
  }
  return withBodyDeadline(() => jsonResponse(upstream, opts.model, target.endpoint));
}

async function safeText(res: Response): Promise<string> {
  try {
    return await res.text();
  } catch {
    return '';
  }
}

/** 非流式：整体读入后提取 usage，并把 model 改回下游模型名 */
async function jsonResponse(
  upstream: Response,
  downstreamModel: string,
  endpoint: string,
): Promise<Omit<ProxyOutcome, 'channel' | 'upstreamModel' | 'attempts'>> {
  let raw: string;
  try {
    raw = await upstream.text();
  } catch (err) {
    throw upstreamError(`读取上游响应失败: ${err instanceof Error ? err.message : String(err)}`);
  }

  let parsed: Record<string, unknown> | null = null;
  try {
    parsed = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    parsed = null;
  }

  if (!parsed) {
    // 上游返回了非 JSON（常见于网关错误页），原样透传并标记错误
    return {
      response: new Response(raw, {
        status: 200,
        headers: { 'content-type': upstream.headers.get('content-type') ?? 'text/plain' },
      }),
      usage: Promise.resolve({
        usage: emptyUsage(true),
        error: '上游返回非 JSON 响应',
      }),
      endpoint,
    };
  }

  const usage =
    extractUsage(parsed.usage) ??
    (() => {
      const text = extractTextFromCompletion(parsed);
      const completion = estimateTokens(text);
      return {
        promptTokens: 0,
        completionTokens: completion,
        totalTokens: completion,
        cachedTokens: 0,
        estimated: true,
      } satisfies TokenUsage;
    })();

  if ('model' in parsed) parsed.model = downstreamModel;

  return {
    response: Response.json(parsed, { status: 200 }),
    usage: Promise.resolve({ usage, error: null }),
    endpoint,
  };
}

/**
 * 流式：原样透传 SSE，同时旁路解析 usage / 累计文本用于用量统计。
 *
 * 三条出口都必须结算用量，否则会出现「流量确实发生了、后台却什么都没有」的黑洞：
 *   1. 上游正常读完        done   —— 结算后关闭
 *   2. 客户端中途断开      cancel —— 用已收到的内容结算
 *   3. 上游中断 / 空闲超时 error  —— 结算并把原因写进 usage_logs.error
 *
 * 第 3 条以前是漏洞：写端被 abort 时 TransformStream 既不调用 flush 也不调用 cancel，
 * usage 永不 resolve，于是断流在后台完全不可见、也不统计用量 —— 而那正是最需要排查的故障。
 *
 * idleMs 是「多久收不到任何数据就放弃」，不是流的总时长。Cloudflare 对 HTTP 请求的
 * 时长没有上限，1M 上下文的长生成可以跑几十分钟；但上游挂死时必须能回收连接，
 * 否则客户端会一直干等。计时只在真正等待上游数据（有未完成的 read）时进行，
 * 客户端读得慢造成的背压不会误判为上游无数据。
 */
function streamResponse(
  upstream: Response,
  idleMs: number,
  endpoint: string,
  onIdleTimeout?: (reason: string) => void,
): Omit<ProxyOutcome, 'channel' | 'upstreamModel' | 'attempts'> {
  const collector = new SSEUsageCollector();
  let settled = false;
  let resolveUsage!: (v: { usage: TokenUsage; error: string | null }) => void;
  const usage = new Promise<{ usage: TokenUsage; error: string | null }>((resolve) => {
    resolveUsage = resolve;
  });

  /** 结算一次用量。三条出口都会调用，重复调用无副作用 */
  const settle = (reason: string | null): void => {
    if (settled) return;
    settled = true;
    // finalize() 会填充 collector.error，因此必须先取值再读 error
    const usage = collector.finalize();
    resolveUsage({ usage, error: reason ?? collector.error });
  };

  const body = upstream.body;
  if (!body) {
    settle('上游返回空响应体');
    return { response: new Response(null, { status: 200 }), usage, endpoint };
  }

  const decoder = new TextDecoder();
  const reader = body.getReader();
  let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;

  const clearIdle = (): void => {
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
  };

  const armIdle = (): void => {
    clearIdle();
    idleTimer = setTimeout(() => {
      idleTimer = undefined;
      const reason = `上游 ${idleMs}ms 无数据，网关已中断本次流式响应`;
      settle(reason);
      onIdleTimeout?.(reason);
      const err = new Error(reason);
      try {
        controller?.error(err);
      } catch {
        /* 流已关闭或已出错，忽略 */
      }
      void reader.cancel(err).catch(() => undefined);
    }, idleMs);
  };

  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
    },

    async pull(c) {
      armIdle();
      try {
        const { done, value } = await reader.read();
        clearIdle();
        // 空闲看门狗或客户端断开已经收尾：此时流已 error / cancel，不能再 close 或 enqueue
        if (settled) return;

        if (done) {
          try {
            collector.push(decoder.decode());
          } catch {
            /* 用量解析失败不应影响收尾 */
          }
          settle(null);
          c.close();
          return;
        }

        c.enqueue(value);
        try {
          collector.push(decoder.decode(value, { stream: true }));
        } catch {
          // 用量解析失败不应影响数据透传
        }
      } catch (err) {
        clearIdle();
        if (settled) return;
        settle(`上游流式响应中断: ${err instanceof Error ? err.message : String(err)}`);
        c.error(err);
      }
    },

    cancel(reason) {
      clearIdle();
      // 客户端中途断开：用已收到的内容结算，否则本次用量会完全丢失
      settle(
        `客户端提前断开（已收到 ${collector.receivedChars} 字符）: ${
          reason instanceof Error ? reason.message : String(reason ?? '')
        }`,
      );
      void reader.cancel(reason).catch(() => undefined);
    },
  });

  const headers = new Headers();
  headers.set('content-type', upstream.headers.get('content-type') ?? 'text/event-stream');
  headers.set('cache-control', 'no-cache');
  // 阻止中间层缓冲，保证 SSE 实时性
  headers.set('x-accel-buffering', 'no');

  return { response: new Response(stream, { status: 200, headers }), usage, endpoint };
}

/**
 * 用量旁路。
 *
 * 以前是「每条 SSE 行都 JSON.parse」：实测 8000 个片段（约 1.5MB）要 6.2ms CPU，
 * 而 Workers 免费版每次调用只有 10ms —— 长回答会直接把预算吃光。现在只把解码后的
 * 文本留着，收尾时做「定位 + 解析一行」：usage 永远在流的末尾，只需要最后一次解析。
 * 同一负载实测降到 1.4ms（无 usage 的兜底路径 3.1ms）。
 *
 * 保留文本有上限：超出后只留末尾（usage 在末尾，丢前面是安全的），因此内存与 CPU
 * 都不随回答长度无界增长。
 */
class SSEUsageCollector {
  private text = '';
  error: string | null = null;
  /** 已接收字符数，用于客户端断开时记录进度 */
  receivedChars = 0;

  push(chunk: string): void {
    if (chunk === '') return;
    this.receivedChars += chunk.length;
    this.text += chunk;
    // 超长响应只保留末尾；这里按 2 倍阈值触发，摊还到每个字符仍是 O(1)
    if (this.text.length > MAX_RETAIN_CHARS * 2) {
      this.text = this.text.slice(-MAX_RETAIN_CHARS);
    }
  }

  /**
   * 收尾结算：优先取上游 usage（精确），取不到再按保留下来的文本估算。
   *
   * 注意顺序 —— 兜底估算与错误提取都在这里做，调用方读到 this.error 前必须先调它。
   */
  finalize(): TokenUsage {
    this.error = this.errorFromText();
    const usage = this.usageFromText();
    if (usage) return usage;
    return this.estimateFromText();
  }

  private usageFromText(): TokenUsage | null {
    const at = this.text.lastIndexOf('"usage"');
    if (at === -1) return null;
    const payload = linePayloadAt(this.text, at);
    if (!payload) return null;
    try {
      const parsed = JSON.parse(payload) as Record<string, unknown>;
      return extractUsage(parsed.usage);
    } catch {
      return null;
    }
  }

  private errorFromText(): string | null {
    const at = this.text.lastIndexOf('"error"');
    if (at === -1) return null;
    const payload = linePayloadAt(this.text, at);
    if (!payload) return null;
    try {
      const parsed = JSON.parse(payload) as Record<string, unknown>;
      const err = parsed.error;
      if (typeof err !== 'object' || err === null) return null;
      const msg = (err as Record<string, unknown>).message;
      return typeof msg === 'string' ? msg : '上游返回错误对象';
    } catch {
      return null;
    }
  }

  /**
   * 兜底估算：统计 content / reasoning_content 里的字符。
   *
   * 用正则从原始 SSE 文本里抠值，而不是逐行 JSON.parse —— 转义序列按原样计长
   * （如 `\n` 记 2 个字符），对估算路径是完全可以接受的偏差，且这条路径本身只在
   * 上游不返回 usage 时才会走到。
   */
  private estimateFromText(): TokenUsage {
    const tally = newTally();
    CONTENT_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = CONTENT_RE.exec(this.text)) !== null) {
      tallyChars(match[1] as string, tally);
    }
    const completion = tokensOfTally(tally);
    return {
      promptTokens: 0,
      completionTokens: completion,
      totalTokens: completion,
      cachedTokens: 0,
      estimated: true,
    };
  }
}
