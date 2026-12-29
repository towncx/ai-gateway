/**
 * 管理登录防爆破窗口。
 *
 * 下游 API 不做 RPM 限流，也不做额度计费；网关的限流只针对管理登录尝试。
 */

/** 同一 IP 在 15 分钟窗口内允许的登录失败次数 */
const LOGIN_MAX_FAILURES = 10;
const LOGIN_WINDOW_MS = 15 * 60_000;

export function loginWindow(now = Date.now()): number {
  return Math.floor(now / LOGIN_WINDOW_MS);
}

export { LOGIN_MAX_FAILURES, LOGIN_WINDOW_MS };
