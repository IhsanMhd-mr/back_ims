import SessionRepo from '../repositories/session.repository.js';
import { getDeviceInfo, isSameDevice } from '../utils/device.fingerprint.js';
import crypto from 'crypto';

/**
 * Session Service
 * Handles business logic for session management
 * Enforces one session per device per user
 */
const SessionService = {
  /**
   * Create a new session for user login
   * If session exists on same device, reuse it with new token
   * Otherwise deactivate previous session on different device
   * 
   * @param {Integer} userId - User ID
   * @param {Object} req - Express request for device info
   * @param {String} expiryHours - Session expiry in hours (default 24)
   * @returns {Object} { sessionId, expiresAt, isNewDevice }
   */
  createLoginSession: async (userId, req, expiryHours = 24) => {
    try {
      // Get device information
      const deviceInfo = getDeviceInfo(req);
      
      // Check for existing session on same device
      const existingSession = await SessionRepo.findSessionByDevice(userId, deviceInfo);
      
      if (existingSession) {
        // Device recognized - reuse session ID with new expiration
        const expiresAt = new Date(Date.now() + expiryHours * 60 * 60 * 1000);
        
        await SessionRepo.updateLastActivity(existingSession.session_id);
        
        return {
          sessionId: existingSession.session_id,
          expiresAt,
          isNewDevice: false,
          message: 'Session refreshed on known device',
        };
      }

      // New device detected - create new session
      const sessionId = crypto.randomUUID();
      const expiresAt = new Date(Date.now() + expiryHours * 60 * 60 * 1000);

      const session = await SessionRepo.createSession(
        userId,
        sessionId,
        deviceInfo,
        expiresAt
      );

      return {
        sessionId: session.session_id,
        expiresAt: session.expires_at,
        isNewDevice: true,
        deviceInfo: deviceInfo,
        message: 'New session created for device',
      };
    } catch (error) {
      throw error;
    }
  },

  /**
   * Validate session exists and is active
   * @param {String} sessionId - Session ID
   * @returns {Object} Session data or null
   */
  validateSession: async (sessionId) => {
    try {
      const session = await SessionRepo.getSessionById(sessionId);
      
      if (!session) {
        return {
          valid: false,
          message: 'Session not found or inactive',
        };
      }

      // Check expiration
      if (new Date() > session.expires_at) {
        await SessionRepo.deactivateSession(sessionId);
        return {
          valid: false,
          message: 'Session expired',
        };
      }

      return {
        valid: true,
        session,
      };
    } catch (error) {
      throw error;
    }
  },

  /**
   * Update session activity
   * Called on each authenticated request
   * @param {String} sessionId - Session ID
   * @returns {Boolean} Success
   */
  updateActivity: async (sessionId) => {
    try {
      return await SessionRepo.updateLastActivity(sessionId);
    } catch (error) {
      throw error;
    }
  },

  /**
   * Logout user - deactivate current session
   * @param {String} sessionId - Session ID
   * @returns {Object} { success, message }
   */
  logout: async (sessionId) => {
    try {
      const result = await SessionRepo.deactivateSession(sessionId);
      
      if (result) {
        return {
          success: true,
          message: 'Session terminated successfully',
        };
      }

      return {
        success: false,
        message: 'Failed to terminate session',
      };
    } catch (error) {
      throw error;
    }
  },

  /**
   * Force logout on all devices except current
   * @param {Integer} userId - User ID
   * @param {String} currentSessionId - Current session to keep active
   * @returns {Object} { success, deactivatedCount }
   */
  logoutOtherDevices: async (userId, currentSessionId) => {
    try {
      const deactivatedCount = await SessionRepo.deactivateOtherSessions(
        userId,
        currentSessionId
      );

      return {
        success: true,
        deactivatedCount,
        message: `Logged out from ${deactivatedCount} other device(s)`,
      };
    } catch (error) {
      throw error;
    }
  },

  /**
   * Force logout everywhere (all devices)
   * @param {Integer} userId - User ID
   * @returns {Object} { success, deactivatedCount }
   */
  logoutEverywhere: async (userId) => {
    try {
      const deactivatedCount = await SessionRepo.deactivateAllUserSessions(userId);

      return {
        success: true,
        deactivatedCount,
        message: `Logged out from all ${deactivatedCount} device(s)`,
      };
    } catch (error) {
      throw error;
    }
  },

  /**
   * Get all active sessions for a user
   * @param {Integer} userId - User ID
   * @returns {Array} Active sessions
   */
  getUserSessions: async (userId) => {
    try {
      const sessions = await SessionRepo.getUserActiveSessions(userId);
      
      return sessions.map(session => ({
        sessionId: session.session_id,
        device: {
          browser: session.device_info?.browser,
          os: session.device_info?.os,
          deviceType: session.device_info?.device_type,
          ipAddress: session.device_info?.ip_address,
        },
        lastActivity: session.last_activity,
        expiresAt: session.expires_at,
      }));
    } catch (error) {
      throw error;
    }
  },

  /**
   * Get current session details
   * @param {String} sessionId - Session ID
   * @returns {Object} Session details
   */
  getCurrentSession: async (sessionId) => {
    try {
      const session = await SessionRepo.getSessionById(sessionId);
      
      if (!session) {
        return null;
      }

      return {
        sessionId: session.session_id,
        userId: session.user_id,
        device: {
          browser: session.device_info?.browser,
          os: session.device_info?.os,
          deviceType: session.device_info?.device_type,
          ipAddress: session.device_info?.ip_address,
        },
        createdAt: session.createdAt,
        lastActivity: session.last_activity,
        expiresAt: session.expires_at,
      };
    } catch (error) {
      throw error;
    }
  },

  /**
   * Clean up expired sessions
   * Run periodically (e.g., via cron job)
   * @returns {Number} Deleted session count
   */
  cleanupExpiredSessions: async () => {
    try {
      return await SessionRepo.cleanupExpiredSessions();
    } catch (error) {
      throw error;
    }
  },
};

export default SessionService;
