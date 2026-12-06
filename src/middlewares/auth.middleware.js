import jwt from 'jsonwebtoken';
import config from '../config/env.js';
import { User } from '../models/user.model.js';
import logger from '../utils/logger.js';

export const ROLES = Object.freeze({
  USER: 'USER',
  ADMIN: 'ADMIN',
  SUPER_ADMIN: 'SUPER_ADMIN',
});

const ROLE_RANK = Object.freeze({
  [ROLES.USER]: 1,
  [ROLES.ADMIN]: 2,
  [ROLES.SUPER_ADMIN]: 3,
});

export function normalizeRole(rawRole) {
  const cleaned = String(rawRole || 'user').trim().toUpperCase().replace(/[\s-]+/g, '_');
  if (cleaned === 'SUPER_ADMIN' || cleaned === 'SUPERADMIN') return ROLES.SUPER_ADMIN;
  if (cleaned === 'ADMIN' || cleaned === 'MANAGER') return ROLES.ADMIN;
  return ROLES.USER;
}

// Short-lived active user cache (10s) to verify revocation/status without DB bottleneck
const userAuthCache = new Map();
const USER_CACHE_TTL_MS = 10_000;

export function invalidateUserAuthCache(userId = null) {
  if (userId != null) {
    userAuthCache.delete(Number(userId));
  } else {
    userAuthCache.clear();
  }
}

async function resolveActiveUser(userId) {
  const numericId = Number(userId);
  if (!Number.isInteger(numericId) || numericId <= 0) return null;

  const now = Date.now();
  const cached = userAuthCache.get(numericId);
  if (cached && now < cached.expiresAt) {
    return cached.user;
  }

  const record = await User.findByPk(numericId, {
    attributes: ['id', 'email', 'first_name', 'last_name', 'role', 'status', 'admin_active'],
  });

  if (!record) {
    userAuthCache.delete(numericId);
    return null;
  }

  const plain = record.get({ plain: true });
  userAuthCache.set(numericId, {
    user: plain,
    expiresAt: now + USER_CACHE_TTL_MS,
  });
  return plain;
}

export const authMiddleware = async (req, res, next) => {
  const traceId = req.traceId || req.requestId || 'no-trace';
  const rawHeader = req.headers.authorization;
  const token = rawHeader && rawHeader.startsWith('Bearer ')
    ? rawHeader.slice(7).trim()
    : rawHeader
      ? String(rawHeader).trim()
      : null;

  if (!token) {
    if (!config.auth.authRequired && !config.env.isStrictSecurity) {
      // Local test bypass ONLY when AUTH_REQUIRED=false in non-strict dev mode
      req.userId = 1;
      req.user = {
        id: 1,
        email: 'local-dev@ims.local',
        role: 'super_admin',
        normalizedRole: ROLES.SUPER_ADMIN,
      };
      return next();
    }

    return res.status(401).json({
      success: false,
      code: 'AUTH_REQUIRED',
      message: 'Authentication token is required',
      traceId,
    });
  }

  let decoded;
  try {
    decoded = jwt.verify(token, config.auth.jwtSecret, { algorithms: ['HS256'] });
  } catch (err) {
    logger.warn('JWT verification failed', { traceId, reason: err?.message });
    return res.status(401).json({
      success: false,
      code: err?.name === 'TokenExpiredError' ? 'TOKEN_EXPIRED' : 'INVALID_TOKEN',
      message: err?.name === 'TokenExpiredError' ? 'Session expired. Please log in again.' : 'Invalid authentication token',
      traceId,
    });
  }

  try {
    const resolvedId = decoded.userId ?? decoded.id;
    const dbUser = await resolveActiveUser(resolvedId);
    if (!dbUser) {
      return res.status(401).json({
        success: false,
        code: 'USER_NOT_FOUND',
        message: 'Authenticated user no longer exists',
        traceId,
      });
    }

    const isAdminActive = dbUser.admin_active !== false;
    const isStatusActive = String(dbUser.status || 'ACTIVE').toUpperCase() === 'ACTIVE';
    if (!isAdminActive || !isStatusActive) {
      return res.status(403).json({
        success: false,
        code: 'ACCOUNT_INACTIVE',
        message: 'User account is deactivated or inactive',
        traceId,
      });
    }

    const normalizedRole = normalizeRole(dbUser.role);
    req.userId = dbUser.id;
    req.user = {
      id: dbUser.id,
      email: dbUser.email,
      first_name: dbUser.first_name,
      last_name: dbUser.last_name,
      role: dbUser.role,
      normalizedRole,
    };

    return next();
  } catch (err) {
    logger.error('Failed to validate authenticated user state', { traceId, error: err });
    return res.status(500).json({
      success: false,
      code: 'AUTH_LOOKUP_FAILED',
      message: 'Authentication verification failed',
      traceId,
    });
  }
};

export function requireMinRole(minimumRole) {
  const minRank = ROLE_RANK[minimumRole] || ROLE_RANK[ROLES.USER];
  return (req, res, next) => {
    const traceId = req.traceId || req.requestId || 'no-trace';
    if (!req.user) {
      return res.status(401).json({
        success: false,
        code: 'AUTH_REQUIRED',
        message: 'Authentication token is required',
        traceId,
      });
    }
    const userRank = ROLE_RANK[req.user.normalizedRole] || 0;
    if (userRank < minRank) {
      return res.status(403).json({
        success: false,
        code: 'FORBIDDEN',
        message: `Insufficient permissions. Required role: ${minimumRole}`,
        traceId,
      });
    }
    return next();
  };
}

export function requireRoles(...allowedRoles) {
  const allowedSet = new Set(allowedRoles.map((r) => normalizeRole(r)));
  return (req, res, next) => {
    const traceId = req.traceId || req.requestId || 'no-trace';
    if (!req.user) {
      return res.status(401).json({
        success: false,
        code: 'AUTH_REQUIRED',
        message: 'Authentication token is required',
        traceId,
      });
    }
    if (!allowedSet.has(req.user.normalizedRole)) {
      return res.status(403).json({
        success: false,
        code: 'FORBIDDEN',
        message: `Insufficient permissions. Allowed roles: ${Array.from(allowedSet).join(', ')}`,
        traceId,
      });
    }
    return next();
  };
}

export default authMiddleware;
