import config from '../config/env.js';

/**
 * Standard HTTP security headers (equivalent to Helmet core protections without extra dependencies).
 */
export function securityHeadersMiddleware(req, res, next) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-Permitted-Cross-Domain-Policies', 'none');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');

  const isSecure = req.secure || req.headers['x-forwarded-proto'] === 'https';
  if (config.env.isProduction || isSecure) {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  next();
}

/**
 * Enforces HTTPS in production / staging when `ENFORCE_HTTPS=true`.
 * Allows internal container liveness/readiness probes (`/health*`) over loopback/HTTP.
 */
export function httpsEnforcementMiddleware(req, res, next) {
  if (!config.server.enforceHttps) return next();
  if (req.path.startsWith('/health')) return next();

  const forwardedProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  const isHttps = req.secure || forwardedProto === 'https';

  if (!isHttps) {
    return res.status(403).json({
      success: false,
      code: 'HTTPS_REQUIRED',
      message: 'HTTPS is required for all API requests in this environment.',
      traceId: req.traceId || req.requestId || 'no-trace',
    });
  }
  return next();
}

/**
 * Request timeout guard so hung downstream operations fail cleanly instead of exhausting sockets.
 */
export function requestTimeoutMiddleware(req, res, next) {
  const timeoutMs = config.server.requestTimeoutMs;
  const timer = setTimeout(() => {
    if (!res.headersSent) {
      res.status(503).json({
        success: false,
        code: 'REQUEST_TIMEOUT',
        message: 'Request timed out while processing.',
        traceId: req.traceId || req.requestId || 'no-trace',
      });
    }
  }, timeoutMs);

  const clear = () => clearTimeout(timer);
  res.on('finish', clear);
  res.on('close', clear);
  next();
}

/**
 * Lightweight in-memory sliding-window rate limiter with automatic bucket cleanup.
 */
export function createRateLimiter({
  windowMs,
  max,
  keyPrefix = 'rl',
  keyGenerator = (req) => req.ip || req.socket?.remoteAddress || 'unknown',
  message = 'Too many requests. Please try again later.',
}) {
  const buckets = new Map();

  // Periodic cleanup so long-running processes never leak stale IP keys
  const cleanupTimer = setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of buckets.entries()) {
      if (now >= entry.resetAt) {
        buckets.delete(key);
      }
    }
  }, Math.max(windowMs, 60_000));

  if (typeof cleanupTimer.unref === 'function') {
    cleanupTimer.unref();
  }

  return function rateLimiterMiddleware(req, res, next) {
    const now = Date.now();
    const rawKey = keyGenerator(req);
    const key = `${keyPrefix}:${rawKey}`;

    let entry = buckets.get(key);
    if (!entry || now >= entry.resetAt) {
      entry = { count: 0, resetAt: now + windowMs };
      buckets.set(key, entry);
    }

    entry.count += 1;
    const remaining = Math.max(0, max - entry.count);
    const retryAfterSeconds = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));

    res.setHeader('X-RateLimit-Limit', String(max));
    res.setHeader('X-RateLimit-Remaining', String(remaining));

    if (entry.count > max) {
      res.setHeader('Retry-After', String(retryAfterSeconds));
      return res.status(429).json({
        success: false,
        code: 'RATE_LIMITED',
        message,
        retryAfterSeconds,
        traceId: req.traceId || req.requestId || 'no-trace',
      });
    }

    return next();
  };
}

export const loginRateLimiter = createRateLimiter({
  windowMs: config.auth.loginRateLimitWindowMs,
  max: config.auth.loginRateLimitMax,
  keyPrefix: 'login',
  keyGenerator: (req) => {
    const ip = req.ip || req.socket?.remoteAddress || 'unknown';
    const email = String(req.body?.email || '').trim().toLowerCase();
    return `${ip}:${email || 'any'}`;
  },
  message: 'Too many login attempts. Please wait before trying again.',
});

export const apiRateLimiter = createRateLimiter({
  windowMs: config.auth.apiRateLimitWindowMs,
  max: config.auth.apiRateLimitMax,
  keyPrefix: 'api',
});
