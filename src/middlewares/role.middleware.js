import { verifyToken } from '../utils/jwt.util.js';
import { User } from '../models/user.model.js';
import SessionService from '../services/session.service.js';

/**
 * Role-based access control middleware with Device-Based Session Management
 * Checks if user has required role and is active
 * Validates session per device
 */

// Authenticate and extract user info from token with session validation
export const authenticate = async (req, res, next) => {
  const traceId = req.traceId || req.requestId || 'no-trace';
  
  try {
    const authHeader = req.headers['authorization'];
    const token = authHeader && authHeader.startsWith('Bearer ') 
      ? authHeader.substring(7) 
      : authHeader;

    if (!token) {
      console.warn(`[RoleMiddleware][${traceId}] No token provided`);
      return res.status(401).json({ 
        success: false, 
        message: 'Authentication required',
        traceId 
      });
    }

    // Verify token using centralized util (throws on invalid/expired)
    const decoded = verifyToken(token);
    const userId = decoded.userId || decoded.id || decoded.user_id;
    const sessionId = decoded.session_id;

    // Fetch user from database
    const user = await User.findByPk(userId);
    
    if (!user) {
      console.warn(`[RoleMiddleware][${traceId}] User not found for token`);
      return res.status(401).json({ 
        success: false, 
        message: 'User not found',
        traceId 
      });
    }

    // Check if user is active
    if (!user.admin_active || user.status !== 'ACTIVE') {
      console.warn(`[RoleMiddleware][${traceId}] User account is deactivated`);
      return res.status(403).json({ 
        success: false, 
        message: 'Account is deactivated. Contact administrator.',
        traceId 
      });
    }

    // Validate session if session_id exists in token
    if (sessionId) {
      try {
        const sessionValidation = await SessionService.validateSession(sessionId);
        
        if (!sessionValidation.valid) {
          console.warn(`[RoleMiddleware][${traceId}] Session validation failed - ${sessionValidation.message}`);
          return res.status(403).json({ 
            success: false, 
            message: sessionValidation.message,
            code: 'SESSION_INVALID',
            traceId 
          });
        }

        // Update session activity
        await SessionService.updateActivity(sessionId);

        // Attach session info to request
        req.sessionId = sessionId;
        req.session_id = sessionId;
      } catch (sessionError) {
        console.error(`[RoleMiddleware][${traceId}] Session validation error:`, sessionError.message);
        // Continue without session validation if service error (graceful fallback)
      }
    }

    // Attach user info to request
    req.userId = userId;
    req.user = {
      id: user.id,
      email: user.email,
      role: user.role,
      firstName: user.first_name,
      lastName: user.last_name
    };

    console.log(`[RoleMiddleware][${traceId}] Authenticated user: ${user.email} (${user.role}) - SessionId: ${sessionId || 'N/A'}`);
    next();
  } catch (error) {
    console.error(`[RoleMiddleware][${traceId}] Authentication error:`, error.message);
    
    if (error.name === 'JsonWebTokenError') {
      return res.status(401).json({ 
        success: false, 
        message: 'Invalid token',
        traceId 
      });
    }
    
    if (error.name === 'TokenExpiredError') {
      return res.status(401).json({ 
        success: false, 
        message: 'Token expired',
        traceId 
      });
    }

    return res.status(500).json({ 
      success: false, 
      message: 'Authentication failed',
      traceId 
    });
  }
};

// Check if user has required role
export const requireRole = (...allowedRoles) => {
  return (req, res, next) => {
    const traceId = req.traceId || req.requestId || 'no-trace';
    
    if (!req.user) {
      console.warn(`[RoleMiddleware][${traceId}] No user in request`);
      return res.status(401).json({ 
        success: false, 
        message: 'Authentication required',
        traceId 
      });
    }

    const userRole = req.user.role;
    
    if (!allowedRoles.includes(userRole)) {
      console.warn(`[RoleMiddleware][${traceId}] Access denied for role: ${userRole}`);
      return res.status(403).json({ 
        success: false, 
        message: `Access denied. Required role: ${allowedRoles.join(' or ')}`,
        traceId 
      });
    }

    console.log(`[RoleMiddleware][${traceId}] Role check passed: ${userRole}`);
    next();
  };
};

// Admin only middleware
export const requireAdmin = requireRole('admin', 'superadmin');

// Manager or above middleware
export const requireManager = requireRole('admin', 'superadmin', 'manager');

// Any authenticated user middleware
export const requireAuth = authenticate;

export default {
  authenticate,
  requireRole,
  requireAdmin,
  requireManager,
  requireAuth
};
