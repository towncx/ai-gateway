/**
 * 上游协议的识别与判定。
 *
 * 渠道可以在后台声明 `capabilities`（空格分隔），告诉网关它原生会说哪几种协议：
 *
 *   chat        OpenAI Chat Completions（默认；老渠道不写 capability 就是这一档）
 *   responses   OpenAI Responses
 *   anthropic   Anthropic Messages
 *
 * 注意：本网关已移除 Responses / Anthropic 协议翻译，只对外提供 OpenAI chat 协议。
 * 因此 `capabilities` 现在**仅作后台展示字段**，不决定转发协议、不参与候选筛选或
 * 排序，也不会触发协议降级或双向翻译。声明错了不会让渠道不可用，也不会走
 * 翻译路径 —— 一切请求都原样转发到上游 chat 端点。
 *
 * `protocolMismatch` / `mentionsOtherEndpoint` 保留下来仅用于识别上游「请改用
 * 另一个端点」的文案（在诊断日志中呈现）；它们不再参与渠道重试或降级决策。
 *
 * 同名模型挂在协议不同的多个上游上时，能力声明不参与任何路由或排序决策。
 */

import type { ChannelRow } from '../types.js';

/** 已知能力，顺序即后台下拉与展示顺序 */
export const CAPABILITY_ORDER = ['anthropic', 'responses', 'chat'] as const;

export type Capability = (typeof CAPABILITY_ORDER)[number];

const KNOWN_CAPABILITIES = new Set<string>(CAPABILITY_ORDER);

/** 别名归一：历史/手填的各种写法都映射到三种标准能力上 */
function normalize(token: string): string | null {
  switch (token) {
    case 'chat':
    case 'openai-chat':
    case 'chat-completions':
      return 'chat';
    case 'responses':
    case 'openai-responses':
    case 'response':
      return 'responses';
    case 'anthropic':
    case 'claude':
    case 'messages':
    case 'anthropic-messages':
      return 'anthropic';
    default:
      return null;
  }
}

/**
 * channels.capabilities → 能力集合。
 *
 * 空串 / NULL 表示「只有 chat」：历史上所有渠道都是这一档，老数据不需要迁移，
 * 行为与升级前完全一致（不声明 = 翻译路径）。
 */
export function channelProtocols(channel: Pick<ChannelRow, 'capabilities'>): Set<string> {
  const raw = (channel.capabilities ?? '').trim().toLowerCase();
  if (raw === '') return new Set(['chat']);
  const out = new Set<string>();
  for (const token of raw.split(/[\s,]+/)) {
    if (token === '') continue;
    const name = normalize(token);
    if (name) out.add(name);
  }
  if (out.size === 0) out.add('chat');
  return out;
}

/** 后台输入 → 规范化的能力串（按 CAPABILITY_ORDER 排序，未知值丢弃） */
export const parseCapabilities = normalizeCapabilities;

export function normalizeCapabilities(raw: unknown): string {
  const tokens: string[] = [];
  const push = (value: unknown): void => {
    if (typeof value === 'string') {
      for (const part of value.split(/[\s,]+/)) tokens.push(part.toLowerCase());
    } else if (Array.isArray(value)) {
      for (const item of value) push(item);
    }
  };
  push(raw);
  const found = new Set<string>();
  for (const token of tokens) {
    if (token === '') continue;
    const name = normalize(token);
    if (name && KNOWN_CAPABILITIES.has(name)) found.add(name);
  }
  return CAPABILITY_ORDER.filter((name) => found.has(name)).join(' ');
}

/**
 * 上游回复是不是「你该用另一个端点」。
 *
 * 只认明确指向协议/端点的说法，普通的 400（参数错、内容违规）不算 —— 那种
 * 换渠道重投只会把同一个错误再吃一遍，还白花一次请求。
 */
const WRONG_PROTOCOL_RE =
  /请改用|does not support \/v1\/(?:responses|chat\/completions|messages)|please use \/v1\/(?:responses|chat\/completions|messages)|only supports? \/v1\/(?:responses|chat\/completions)|不支持 \/v1\/(?:responses|chat\/completions|messages)/i;

export function mentionsOtherEndpoint(body: string): boolean {
  return WRONG_PROTOCOL_RE.test((body || '').slice(0, 4000));
}

/**
 * 上游体看起来是「用错端点」时给出原因，否则 null（视为真正的调用方错误）。
 *
 * 仅供诊断日志呈现，不再参与渠道重试或协议降级：本网关只转发 OpenAI chat，
 * 上游若拒绝，就作为调用方 4xx 原样回传，不做翻译重试。普通的 400（参数错、
 * 内容违规）不算 —— 那种重投只会把同一个错误再吃一遍，还白花一次请求。
 */
export function protocolMismatch(status: number, body: string): string | null {
  if (status !== 400 && status !== 404 && status !== 415) return null;
  if (!mentionsOtherEndpoint(body)) return null;
  const match = /\/v1\/(responses|messages)/i.exec(body);
  return match ? `要求改用 /v1/${(match[1] ?? '').toLowerCase()}` : '要求改用原生端点';
}
