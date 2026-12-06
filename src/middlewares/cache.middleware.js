import crypto from 'node:crypto';
import { cache, DEFAULT_CACHE_TTL } from '../utils/cache.js';

const NON_CACHEABLE_PREFIXES = ['/users', '/health', '/system'];

// Authenticated-safe caching middleware for GET requests:
// - Never serves cached data across different Authorization credentials or to unauthenticated callers
// - Never caches identity/user/health/system endpoints
// - Clears cached GET responses after any successful write
export default function cacheMiddleware(req, res, next) {
  if (req.method !== 'GET') {
    res.on('finish', () => {
      if (res.statusCode >= 200 && res.statusCode < 300 && typeof cache.clear === 'function') {
        cache.clear().catch((err) => console.error('[cacheMiddleware] clear error', err));
      }
    });
    return next();
  }

  if (
    (res.locals && res.locals.noCache) ||
    NON_CACHEABLE_PREFIXES.some((prefix) => req.path.startsWith(prefix))
  ) {
    return next();
  }

  // Scope cache key to caller's Authorization credential so an unauthenticated request
  // or lower-privileged user can NEVER read a cached response from an authenticated/admin session.
  const rawAuth = String(req.headers.authorization || '').trim();
  if (!rawAuth) {
    return next();
  }

  const authScope = crypto.createHash('sha256').update(rawAuth).digest('hex').slice(0, 16);
  const baseKey = res.locals && res.locals.cacheKey ? res.locals.cacheKey : req.originalUrl;
  const key = `${authScope}:${baseKey}`;

  (async () => {
    try {
      const cached = await cache.get(key);
      if (cached != null) {
        return res.json(cached);
      }
    } catch (err) {
      console.error('[cacheMiddleware] read error', err);
    }

    const originalJson = res.json.bind(res);

    res.json = async (body) => {
      try {
        const shouldSkip = Boolean(
          (res.locals && res.locals.noCache) ||
            res.statusCode < 200 ||
            res.statusCode >= 300 ||
            (body && typeof body === 'object' && body.success === false),
        );

        if (!shouldSkip) {
          const ttl = res.locals && res.locals.cacheTTL ? res.locals.cacheTTL : DEFAULT_CACHE_TTL;
          const tags = res.locals && res.locals.cacheTags ? res.locals.cacheTags : null;

          if (Array.isArray(tags) && tags.length > 0 && cache.setWithTags) {
            cache.setWithTags(key, body, ttl, tags).catch((e) => console.error('[cacheMiddleware] write error', e));
          } else {
            cache.set(key, body, ttl).catch((e) => console.error('[cacheMiddleware] write error', e));
          }
        }
      } catch (err) {
        console.error('[cacheMiddleware] cache set error', err);
      }
      return originalJson(body);
    };

    return next();
  })();
}
