/**
 * 下游鉴权。
 *
 * 下游 Key 以 SHA-256 哈希入库，明文只在创建时返回一次。校验顺序为
 * 「格式 → 存在 → 启用 → 过期 → 用户状态」，任一步失败都返回明确的 401/403，
 * 不泄漏其他 Key 或用户的信息。网关不做额度与速率限制，也不按用量计费。
 */

import { sha256Hex } from './crypto.js';
import { findKeyByHash, getUser } from './db.js';
import { forbidden, unauthorized } from './errors.js';
import type { ApiKeyRow, AuthContext, Env, UserRow } from '../types.js';

/**
 * 从请求头提取下游 Key。
 *
 * 兼容三种客户端习惯，避免用户因为「头部形态不对」而看到 401 却查不到原因：
 *   Authorization: Bearer <key>   —— OpenAI 官方 SDK、绝大多数客户端
 *   x-api-key: <key>              —— Anthropic 风格（Claude Code、Cline 等）
 *   api-key: <key>                —— Azure OpenAI 风格
 * 另外容忍把裸 Key 直接塞进 Authorization（不带 Bearer）的客户端；
 * 只接受不含空格的整串，因此 `Basic xxx` 之类不会被误当成 Key。
 */
export function extractBearer(request: Request): string | null {
  const auth = (request.headers.get('authorization') ?? '').trim();
  if (auth) {
    const m = /^Bearer\s+(.+)$/i.exec(auth);
    if (m?.[1]) return m[1].trim();
    if (!/\s/.test(auth)) return auth;
  }
  const xApiKey = request.headers.get('x-api-key') ?? request.headers.get('api-key');
  if (xApiKey) return xApiKey.trim();
  return null;
}

export async function authenticate(request: Request, env: Env): Promise<AuthContext> {
  const raw = extractBearer(request);
  if (!raw) throw unauthorized('缺少 API Key，请在 Authorization 头中提供 Bearer <key>');
  if (!raw.startsWith('sk-') || raw.length < 20) throw unauthorized('API Key 格式不正确');

  const hash = await sha256Hex(raw);
  const key = await findKeyByHash(env.DB, hash);
  if (!key) throw unauthorized('API Key 不存在或已被删除');

  const user = await getUser(env.DB, key.user_id);
  if (!user) throw unauthorized('API Key 所属用户不存在');

  return authenticateKey(key, user);
}

/**
 * 已持有 Key / User 行时执行与 authenticate 完全相同的状态校验。
 *
 * 给管理后台「测试 Chat」留空 Key 的场景使用：明文不入库，无法从 Key 行反推
 * Bearer 头，但校验口径必须与真实下游请求一致，测出来的结果才有意义。
 */
export function authenticateKey(key: ApiKeyRow, user: UserRow): AuthContext {
  if (key.status !== 'active') throw forbidden('该 API Key 已被禁用');
  if (key.expires_at != null && key.expires_at <= Date.now()) {
    throw unauthorized('该 API Key 已过期');
  }
  if (user.status !== 'active') throw forbidden('该账号已被禁用');

  return { key, user };
}
