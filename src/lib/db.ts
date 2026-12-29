/** D1 访问辅助：统一语句构造、批量写入与分页 */

import type {
  ApiKeyRow,
  ModelRow,
  UsageEntry,
  UserRow,
} from '../types.js';

export async function all<T>(stmt: D1PreparedStatement): Promise<T[]> {
  const res = await stmt.all<T>();
  return (res.results ?? []) as T[];
}

export async function first<T>(stmt: D1PreparedStatement): Promise<T | null> {
  return (await stmt.first<T>()) ?? null;
}

export async function run(stmt: D1PreparedStatement): Promise<D1Result> {
  return await stmt.run();
}

/** 批量执行；D1 batch 在单事务内提交 */
export async function batch(db: D1Database, stmts: D1PreparedStatement[]): Promise<void> {
  if (stmts.length === 0) return;
  await db.batch(stmts);
}

/** 通用分页查询，返回数据与总数（withCount 为 false 时只取当页数据） */
export async function paginate<T>(
  db: D1Database,
  opts: {
    select: string;
    from: string;
    where?: string;
    params?: unknown[];
    orderBy?: string;
    limit: number;
    offset: number;
    /** 是否统计总数。COUNT(*) 会扫描整个结果集，数据量大时按需关闭 */
    withCount?: boolean;
  },
): Promise<{ items: T[]; total: number | null }> {
  const where = opts.where ? ` WHERE ${opts.where}` : '';
  const orderBy = opts.orderBy ? ` ORDER BY ${opts.orderBy}` : '';
  const params = opts.params ?? [];

  const listStmt = db
    .prepare(`SELECT ${opts.select} FROM ${opts.from}${where}${orderBy} LIMIT ? OFFSET ?`)
    .bind(...params, opts.limit, opts.offset);

  if (opts.withCount === false) {
    return { items: await all<T>(listStmt), total: null };
  }

  const countStmt = db
    .prepare(`SELECT COUNT(*) AS n FROM ${opts.from}${where}`)
    .bind(...params);

  const [items, count] = await Promise.all([all<T>(listStmt), first<{ n: number }>(countStmt)]);
  return { items, total: count?.n ?? 0 };
}

/**
 * 写入请求日志（排查用）。
 *
 * 网关不计费、不累计额度，只记模型、状态码、耗时、错误与 token 用量；
 * 旧的 cost_usd 列保持数据库默认值 0，代码不再读写。
 *
 * 结算在请求结束时进行，不能失败后阻塞响应，因此调用方需自行 catch；
 * last_used_at 会被节流（见 touchKey），避免为了一次展示时间而每请求写一行。
 */
export async function recordUsage(db: D1Database, entry: UsageEntry): Promise<void> {
  const stmts: D1PreparedStatement[] = [
    db
      .prepare(
        `INSERT INTO usage_logs (
           ts, request_id, user_id, key_id, channel_id, model, upstream_model,
           prompt_tokens, completion_tokens, total_tokens, cached_tokens, estimated,
           latency_ms, status_code, stream, error, ip, ua
         ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .bind(
        Date.now(),
        entry.requestId,
        entry.userId,
        entry.keyId,
        entry.channelId,
        entry.model,
        entry.upstreamModel,
        entry.promptTokens,
        entry.completionTokens,
        entry.totalTokens,
        entry.cachedTokens,
        entry.estimated,
        entry.latencyMs,
        entry.statusCode,
        entry.stream,
        entry.error,
        entry.ip,
        entry.ua,
      ),
  ];

  if (entry.keyId != null && entry.touchKey !== false) {
    stmts.push(
      db.prepare('UPDATE api_keys SET last_used_at = ? WHERE id = ?').bind(Date.now(), entry.keyId),
    );
  }

  await batch(db, stmts);
}

// ---------------------------------------------------------------- 设置

export async function getSetting(db: D1Database, key: string): Promise<string | null> {
  const row = await first<{ value: string }>(
    db.prepare('SELECT value FROM settings WHERE key = ?').bind(key),
  );
  return row?.value ?? null;
}

export async function setSetting(db: D1Database, key: string, value: string): Promise<void> {
  await run(
    db
      .prepare(
        `INSERT INTO settings (key, value, updated_at) VALUES (?,?,?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .bind(key, value, Date.now()),
  );
}

// ---------------------------------------------------------------- 类型化查询

export async function getUser(db: D1Database, id: number): Promise<UserRow | null> {
  return first<UserRow>(db.prepare('SELECT * FROM users WHERE id = ?').bind(id));
}

export async function getModel(db: D1Database, id: string): Promise<ModelRow | null> {
  return first<ModelRow>(db.prepare('SELECT * FROM models WHERE id = ?').bind(id));
}

export async function findKeyByHash(db: D1Database, keyHash: string): Promise<ApiKeyRow | null> {
  return first<ApiKeyRow>(db.prepare('SELECT * FROM api_keys WHERE key_hash = ?').bind(keyHash));
}
