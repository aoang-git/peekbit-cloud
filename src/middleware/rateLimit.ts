import type { MiddlewareHandler } from 'hono';

interface Bucket {
  count: number;
  resetAt: number;
}

/**
 * 轻量内存固定窗口限流器，防止注册/登录暴力尝试与计数接口滥刷。
 */
export function createRateLimiter(options: {
  windowMs: number;
  maxRequests: number;
  keyPrefix: string;
}): MiddlewareHandler {
  const buckets = new Map<string, Bucket>();

  return async (c, next) => {
    const now = Date.now();
    // 周期性清理过期桶，防止长期运行内存增长
    if (buckets.size > 2000) {
      for (const [k, b] of buckets.entries()) {
        if (b.resetAt <= now) {
          buckets.delete(k);
        }
      }
    }

    const forwarded = c.req.header('x-forwarded-for')?.split(',')[0]?.trim();
    const realIp = c.req.header('x-real-ip')?.trim();
    const clientIp = forwarded || realIp || 'local';
    const key = `${options.keyPrefix}:${clientIp}`;

    const current = buckets.get(key);
    if (!current || current.resetAt <= now) {
      buckets.set(key, { count: 1, resetAt: now + options.windowMs });
      await next();
      return;
    }

    if (current.count >= options.maxRequests) {
      const retryAfterSec = Math.max(
        1,
        Math.ceil((current.resetAt - now) / 1000),
      );
      c.header('Retry-After', String(retryAfterSec));
      return c.json(
        {
          error: 'RATE_LIMITED',
          message: `操作过于频繁，请 ${retryAfterSec} 秒后再试`,
        },
        429,
      );
    }

    current.count += 1;
    await next();
  };
}
