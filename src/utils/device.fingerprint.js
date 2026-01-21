import crypto from 'crypto';
import { UAParser } from 'ua-parser-js';

/**
 * Device Fingerprinting Utility
 * Generates device identifiers to track one session per device
 */

/**
 * Extract and parse device information from request
 * @param {Object} req - Express request object
 * @returns {Object} Device information
 */
export function getDeviceInfo(req) {
  const userAgent = req.headers['user-agent'] || '';
  const ipAddress = getClientIP(req);
  
  // Parse user agent
  const parser = new UAParser(userAgent);
  const uaResult = parser.getResult();
  
  return {
    user_agent: userAgent,
    browser: `${uaResult.browser.name} ${uaResult.browser.version}`,
    os: `${uaResult.os.name} ${uaResult.os.version}`,
    device_type: uaResult.device.type || 'desktop',
    ip_address: ipAddress,
  };
}

/**
 * Generate device fingerprint - unique identifier per device
 * Combines: User-Agent, OS, Browser, IP address
 * @param {Object} deviceInfo - Device information object
 * @returns {String} Hash fingerprint
 */
export function generateDeviceFingerprint(deviceInfo) {
  const fingerprintString = `${deviceInfo.user_agent}|${deviceInfo.os}|${deviceInfo.browser}|${deviceInfo.ip_address}`;
  return crypto
    .createHash('sha256')
    .update(fingerprintString)
    .digest('hex');
}

/**
 * Extract client IP address from request
 * Handles proxies and load balancers
 * @param {Object} req - Express request object
 * @returns {String} Client IP address
 */
function getClientIP(req) {
  // Check for IP from proxies
  const forwarded = req.headers['x-forwarded-for'];
  if (forwarded) {
    return forwarded.split(',')[0].trim();
  }
  
  // Direct connection
  return req.connection.remoteAddress || 
         req.socket.remoteAddress || 
         req.connection.socket?.remoteAddress ||
         'unknown';
}

/**
 * Check if two devices are the same
 * Compares device fingerprints with tolerance for minor variations
 * @param {Object} deviceInfo1 - First device info
 * @param {Object} deviceInfo2 - Second device info
 * @returns {Boolean} Whether devices are the same
 */
export function isSameDevice(deviceInfo1, deviceInfo2) {
  // Compare key characteristics
  return (
    deviceInfo1.os === deviceInfo2.os &&
    deviceInfo1.browser === deviceInfo2.browser &&
    deviceInfo1.device_type === deviceInfo2.device_type
  );
}

/**
 * Format device info for display
 * @param {Object} deviceInfo - Device information object
 * @returns {String} Human-readable device description
 */
export function formatDeviceInfo(deviceInfo) {
  return `${deviceInfo.browser} on ${deviceInfo.os} (${deviceInfo.device_type}) - ${deviceInfo.ip_address}`;
}
