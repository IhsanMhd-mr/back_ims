import { verifyToken } from '../utils/jwt.util.js';
import SessionService from '../services/session.service.js';

/**
 * Enhanced Authentication Middleware with Device-Based Session Validation
 * Validates JWT token and ensures session is active and not expired
 * Tracks activity on authenticated sessions
 */
const authMiddleware = async (req, res, next) => {
  const traceId = req.traceId || req.requestId || 'no-trace';
  const authHeader = req.headers['authorization'];

  if (!authHeader) {
    console.warn(`[AuthMiddleware][${traceId}] No authorization header provided`);
    return res.status(401).json({
      success: false,
      message: 'No token provided',
      traceId,
    });
  }

  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : authHeader;

  try {
    const decoded = verifyToken(token);

    const userId = decoded.user_id || decoded.userId;
    const sessionId = decoded.session_id;

    if (!userId) {
      console.warn(`[AuthMiddleware][${traceId}] No user_id in token`);
      return res.status(403).json({
        success: false,
        message: 'Invalid token payload',
        traceId,
      });
    }

    if (sessionId) {
      const sessionValidation = await SessionService.validateSession(sessionId);
      if (!sessionValidation.valid) {
        console.warn(`[AuthMiddleware][${traceId}] Session invalid - ${sessionValidation.message}`);
        return res.status(403).json({
          success: false,
          message: sessionValidation.message,
          code: 'SESSION_INVALID',
          traceId,
        });
      }

      await SessionService.updateActivity(sessionId);
      req.sessionId = sessionId;
      req.session_id = sessionId;
    }

    req.userId = userId;
    req.user = {
      id: userId,
      ...decoded,
    };

    console.log(`[AuthMiddleware][${traceId}] Authenticated - UserId: ${userId}, SessionId: ${sessionId || 'N/A'}`);
    next();
  } catch (err) {
    console.warn(`[AuthMiddleware][${traceId}] Token verification failed:`, err?.message);
    return res.status(403).json({
      success: false,
      message: 'Failed to authenticate token',
      traceId,
    });
  }
};

export default authMiddleware;