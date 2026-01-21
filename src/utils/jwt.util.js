import jwt from 'jsonwebtoken';
import crypto from 'crypto';

const JWT_SECRET = process.env.JWT_SECRET || 'your-super-secret-jwt-key-change-in-production';
const JWT_EXPIRY = process.env.JWT_EXPIRY || '24h';
const REFRESH_TOKEN_EXPIRY = process.env.REFRESH_TOKEN_EXPIRY || '7d';

/**
 * Generate JWT access token with minimal payload
 * @param {Object} payload - { user_id, session_id }
 * @returns {String} JWT token
 */
export function generateAccessToken(payload) {
  return jwt.sign(
    {
      user_id: payload.user_id,
      session_id: payload.session_id || crypto.randomUUID(),
      type: 'access',
    },
    JWT_SECRET,
    { expiresIn: JWT_EXPIRY }
  );
}

/**
 * Generate refresh token (optional)
 * @param {Object} payload - { user_id, session_id }
 * @returns {String} JWT refresh token
 */
export function generateRefreshToken(payload) {
  return jwt.sign(
    {
      user_id: payload.user_id,
      session_id: payload.session_id || crypto.randomUUID(),
      type: 'refresh',
    },
    JWT_SECRET,
    { expiresIn: REFRESH_TOKEN_EXPIRY }
  );
}

/**
 * Verify and decode JWT token
 * @param {String} token - JWT token
 * @returns {Object} Decoded payload
 * @throws {Error} If token is invalid or expired
 */
export function verifyToken(token) {
  try {
    return jwt.verify(token, JWT_SECRET);
  } catch (error) {
    if (error.name === 'TokenExpiredError') {
      throw new Error('Token expired');
    }
    if (error.name === 'JsonWebTokenError') {
      throw new Error('Invalid token');
    }
    throw error;
  }
}

/**
 * Extract token from Authorization header
 * @param {String} authHeader - Authorization header value
 * @returns {String|null} Token or null
 */
export function extractTokenFromHeader(authHeader) {
  if (!authHeader) return null;
  
  // Support both "Bearer <token>" and plain token
  const parts = authHeader.split(' ');
  if (parts.length === 2 && parts[0] === 'Bearer') {
    return parts[1];
  }
  if (parts.length === 1) {
    return parts[0];
  }
  
  return null;
}

/**
 * Decode token without verification (for debugging)
 * @param {String} token - JWT token
 * @returns {Object|null} Decoded payload or null
 */
export function decodeToken(token) {
  try {
    return jwt.decode(token);
  } catch (error) {
    return null;
  }
}
