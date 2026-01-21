import { Session } from '../models/session.model.js';
import { User } from '../models/user.model.js';
import { Op } from 'sequelize';

/**
 * Session Repository
 * Handles all session-related database operations
 */
const SessionRepo = {
  /**
   * Create a new session for a user
   * @param {Integer} userId - User ID
   * @param {String} sessionId - Unique session ID
   * @param {Object} deviceInfo - Device information
   * @param {String} expiresAt - Expiration timestamp
   * @returns {Object} Created session
   */
  createSession: async (userId, sessionId, deviceInfo, expiresAt) => {
    try {
      const session = await Session.create({
        user_id: userId,
        session_id: sessionId,
        device_info: deviceInfo,
        is_active: true,
        last_activity: new Date(),
        expires_at: expiresAt,
      });
      return session;
    } catch (error) {
      throw error;
    }
  },

  /**
   * Get active session by session ID
   * @param {String} sessionId - Session ID
   * @returns {Object} Session or null
   */
  getSessionById: async (sessionId) => {
    try {
      const session = await Session.findOne({
        where: {
          session_id: sessionId,
          is_active: true,
        },
      });
      return session;
    } catch (error) {
      throw error;
    }
  },

  /**
   * Get all active sessions for a user
   * @param {Integer} userId - User ID
   * @returns {Array} Active sessions
   */
  getUserActiveSessions: async (userId) => {
    try {
      const sessions = await Session.findAll({
        where: {
          user_id: userId,
          is_active: true,
          expires_at: {
            [Op.gt]: new Date(),
          },
        },
        order: [['last_activity', 'DESC']],
      });
      return sessions;
    } catch (error) {
      throw error;
    }
  },

  /**
   * Find existing session for a user on a specific device
   * @param {Integer} userId - User ID
   * @param {Object} deviceInfo - Device information
   * @returns {Object} Session or null
   */
  findSessionByDevice: async (userId, deviceInfo) => {
    try {
      const sessions = await Session.findAll({
        where: {
          user_id: userId,
          is_active: true,
          expires_at: {
            [Op.gt]: new Date(),
          },
        },
      });

      // Compare device information
      for (const session of sessions) {
        if (session.device_info) {
          if (
            session.device_info.os === deviceInfo.os &&
            session.device_info.browser === deviceInfo.browser &&
            session.device_info.device_type === deviceInfo.device_type
          ) {
            return session;
          }
        }
      }
      return null;
    } catch (error) {
      throw error;
    }
  },

  /**
   * Update session last activity
   * @param {String} sessionId - Session ID
   * @returns {Boolean} Success status
   */
  updateLastActivity: async (sessionId) => {
    try {
      const result = await Session.update(
        { last_activity: new Date() },
        { where: { session_id: sessionId } }
      );
      return result[0] > 0;
    } catch (error) {
      throw error;
    }
  },

  /**
   * Deactivate a specific session
   * @param {String} sessionId - Session ID
   * @returns {Boolean} Success status
   */
  deactivateSession: async (sessionId) => {
    try {
      const result = await Session.update(
        { is_active: false },
        { where: { session_id: sessionId } }
      );
      return result[0] > 0;
    } catch (error) {
      throw error;
    }
  },

  /**
   * Deactivate all sessions for a user except specified session
   * @param {Integer} userId - User ID
   * @param {String} excludeSessionId - Session ID to keep active
   * @returns {Number} Number of deactivated sessions
   */
  deactivateOtherSessions: async (userId, excludeSessionId) => {
    try {
      const result = await Session.update(
        { is_active: false },
        {
          where: {
            user_id: userId,
            session_id: {
              [Op.ne]: excludeSessionId,
            },
          },
        }
      );
      return result[0];
    } catch (error) {
      throw error;
    }
  },

  /**
   * Deactivate all sessions for a user
   * @param {Integer} userId - User ID
   * @returns {Number} Number of deactivated sessions
   */
  deactivateAllUserSessions: async (userId) => {
    try {
      const result = await Session.update(
        { is_active: false },
        { where: { user_id: userId } }
      );
      return result[0];
    } catch (error) {
      throw error;
    }
  },

  /**
   * Clean up expired sessions
   * @returns {Number} Number of deleted sessions
   */
  cleanupExpiredSessions: async () => {
    try {
      const result = await Session.destroy({
        where: {
          expires_at: {
            [Op.lt]: new Date(),
          },
        },
      });
      return result;
    } catch (error) {
      throw error;
    }
  },

  /**
   * Get session with user details
   * @param {String} sessionId - Session ID
   * @returns {Object} Session with user
   */
  getSessionWithUser: async (sessionId) => {
    try {
      const session = await Session.findOne({
        where: {
          session_id: sessionId,
          is_active: true,
        },
        include: [
          {
            model: User,
            attributes: ['id', 'email', 'first_name', 'last_name', 'role', 'status'],
          },
        ],
      });
      return session;
    } catch (error) {
      throw error;
    }
  },

  /**
   * Get all active sessions for a user with pagination
   * @param {Integer} userId - User ID
   * @param {Integer} limit - Limit per page
   * @param {Integer} offset - Offset
   * @returns {Object} { sessions, total, count }
   */
  getUserSessionsPaginated: async (userId, limit = 10, offset = 0) => {
    try {
      const { rows, count } = await Session.findAndCountAll({
        where: {
          user_id: userId,
          is_active: true,
          expires_at: {
            [Op.gt]: new Date(),
          },
        },
        limit,
        offset,
        order: [['last_activity', 'DESC']],
      });
      return {
        sessions: rows,
        total: count,
        count: rows.length,
      };
    } catch (error) {
      throw error;
    }
  },
};

export default SessionRepo;
