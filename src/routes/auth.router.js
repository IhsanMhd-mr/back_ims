import express from 'express';
import AuthController from '../controllers/auth.controller.js';
import { authenticate, requireAdmin } from '../middlewares/role.middleware.js';

const router = express.Router();

/**
 * Authentication Routes
 * All routes handle JWT-based authentication
 */

// ==================
// PUBLIC ROUTES
// ==================

/**
 * User Login
 * POST /auth/login
 * Body: { email, password }
 * Returns: { success, token, role, user }
 */
router.post('/login', AuthController.login);

// ==================
// PROTECTED ROUTES
// ==================

/**
 * User Logout (Current Device Only)
 * POST /auth/logout
 * Requires: Valid JWT token
 * Deactivates session for current device only
 * Other devices remain logged in
 */
router.post('/logout', authenticate, AuthController.logout);

/**
 * Logout from All Devices
 * POST /auth/logout-everywhere
 * Requires: Valid JWT token
 * Deactivates all active sessions across all devices
 */
router.post('/logout-everywhere', authenticate, AuthController.logoutEverywhere);

/**
 * Logout from Other Devices
 * POST /auth/logout-other-devices
 * Requires: Valid JWT token
 * Deactivates sessions on all other devices, keeps current device active
 */
router.post('/logout-other-devices', authenticate, AuthController.logoutOtherDevices);

/**
 * Get Active Sessions
 * GET /auth/sessions
 * Requires: Valid JWT token
 * Returns: List of all active sessions on different devices
 */
router.get('/sessions', authenticate, AuthController.getSessions);

/**
 * Get Current User Info
 * GET /auth/me
 * Requires: Valid JWT token
 * Returns: Current user profile data
 */
router.get('/me', authenticate, AuthController.me);

/**
 * Get User Permissions
 * GET /auth/me/permissions
 * Requires: Valid JWT token
 * Returns: { role, permissions[] }
 */
router.get('/me/permissions', authenticate, AuthController.getPermissions);

/**
 * Change Password
 * POST /auth/change-password
 * Requires: Valid JWT token
 * Body: { currentPassword, newPassword }
 */
router.post('/change-password', authenticate, AuthController.changePassword);

// ==================
// ADMIN ROUTES
// ==================

/**
 * Register New User
 * POST /auth/register
 * Requires: Valid JWT token + Admin role
 * Body: { email, password, firstName, lastName, contactNumber, role }
 */
router.post('/register', authenticate, requireAdmin, AuthController.register);

export default router;
