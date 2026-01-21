import UserService from "../services/user.service.js";
import UserRepo from "../repositories/user.repository.js";
import SessionService from "../services/session.service.js";
import { generateAccessToken } from "../utils/jwt.util.js";
import bcrypt from "bcrypt";
import jwt from "jsonwebtoken";

/**
 * Authentication Controller
 * Handles all authentication-related endpoints
 * Device-based session management: one active session per device per user
 */
const AuthController = {
  /**
   * User Login with Device-Based Session Management
   * Authenticates user with email and password
   * Creates/reuses session based on device fingerprint
   * Returns JWT token tied to session_id
   */
  login: async (req, res) => {
    const { email, username, identifier, password } = req.body;
    const loginId = email || identifier || username;
    const traceId = req.traceId || req.requestId || 'no-trace';
    console.log(`[AuthController][${traceId}] Login request received for identifier: ${email,"-", username,"-", identifier,"-", password ? '---' : 'EMPTY'}`);
    try {
      // Validate input
      console.log(`[AuthController][${traceId}] Login attempt for identifier: ${loginId ? '---' : 'EMPTY'}, password: ${password ? '---' : 'MISSING'}`);
      if (!loginId || !password) {
        return res.status(400).json({
          success: false,
          message: 'Identifier (email or username) and password are required',
          traceId
        });
      }

      // Use existing userLogin service for authentication (accepts email or username)
      const result = await UserService.userLogin(loginId, password);
      
      if (!result.status) {
        return res.status(400).json({
          success: false,
          message: result.message,
          access: result.access,
          traceId
        });
      }

      // Authentication successful - create/refresh session
      const sessionData = await SessionService.createLoginSession(
        result.user.id,
        req,
        24 // 24-hour session expiry
      );

      // Generate JWT token with session_id
      const token = generateAccessToken({
        user_id: result.user.id,
        session_id: sessionData.sessionId,
      });

      console.log(`[AuthController][${traceId}] User ${loginId} logged in. Device: ${sessionData.isNewDevice ? 'NEW' : 'KNOWN'}. SessionId: ${sessionData.sessionId}`);
      console.log(`[AuthController][${token}] Generated token for user ${loginId} ------ <<<<<<<<`);

      // Return structured data to match frontend expectations
      return res.status(200).json({
        success: true,
        message: result.message,
        data: {
          access_token: token,
          refresh_token: null,
          user: {
            id: result.user.id,
            email: result.user.email,
            username: result.user.username || null,
            firstName: result.user.first_name,
            lastName: result.user.last_name,
            role: result.user.role,
          }
        },
        access: result.access,
        role: result.user.role,
        sessionId: sessionData.sessionId,
        isNewDevice: sessionData.isNewDevice,
        expiresAt: sessionData.expiresAt,
      });
    } catch (error) {
      console.error(`[AuthController][${traceId}] Login error:`, error);
      return res.status(500).json({
        success: false,
        message: 'Error occurred during login',
        traceId
      });
    }
  },

  /**
   * User Registration
   * Creates a new user account
   * Admin/Superadmin only
   */
  register: async (req, res) => {
    const { email, username, password, firstName, lastName, contactNumber, role = 'user' } = req.body;
    const traceId = req.traceId || req.requestId || 'no-trace';
    
    try {
      // Validate required fields
      if (!email || !password || !firstName || !lastName || !contactNumber) {
        return res.status(400).json({
          success: false,
          message: 'Missing required fields: email, password, firstName, lastName, contactNumber',
          traceId
        });
      }

      // Additional validation: ensure user is authenticated and is admin
      if (!req.user) {
        return res.status(401).json({
          success: false,
          message: 'Authentication required',
          traceId
        });
      }

      if (!['admin', 'superadmin'].includes(req.user.role)) {
        return res.status(403).json({
          success: false,
          message: 'Only administrators can register new users',
          traceId
        });
      }

      // Use existing registerUser service
      const result = await UserService.registerUser(
        email,
        username,
        password,
        firstName,
        lastName,
        contactNumber,
        role
      );

      if (result.status) {
        return res.status(201).json({
          success: true,
          message: result.message,
          user: { 
            userId: result.userId, 
            email: email, 
            role: role 
          },
          traceId
        });
      } else {
        return res.status(400).json({
          success: false,
          message: result.message,
          traceId
        });
      }
    } catch (error) {
      console.error(`[AuthController][${traceId}] Registration error:`, error);
      return res.status(500).json({
        success: false,
        message: 'Error occurred while registering user',
        traceId
      });
    }
  },

  /**
   * User Logout with Device-Specific Session Termination
   * Deactivates only the current device session
   * Other devices remain logged in
   */
  logout: async (req, res) => {
    const traceId = req.traceId || req.requestId || 'no-trace';
    
    try {
      const sessionId = req.sessionId || req.session_id;
      const userId = req.userId || req.user?.id;

      if (!sessionId) {
        return res.status(400).json({
          success: false,
          message: 'Session ID not found in request',
          traceId
        });
      }

      // Logout current device session only
      const result = await SessionService.logout(sessionId);

      if (result.success) {
        console.log(`[AuthController][${traceId}] User ${userId} logged out from device. SessionId: ${sessionId}`);
        
        return res.status(200).json({
          success: true,
          message: result.message,
          traceId
        });
      }

      return res.status(400).json({
        success: false,
        message: result.message,
        traceId
      });
    } catch (error) {
      console.error(`[AuthController][${traceId}] Logout error:`, error);
      return res.status(500).json({
        success: false,
        message: 'Error occurred during logout',
        traceId
      });
    }
  },

  /**
   * Logout from All Devices
   * Deactivates all active sessions for user
   */
  logoutEverywhere: async (req, res) => {
    const traceId = req.traceId || req.requestId || 'no-trace';
    
    try {
      const userId = req.userId || req.user?.id;

      if (!userId) {
        return res.status(401).json({
          success: false,
          message: 'User not authenticated',
          traceId
        });
      }

      const result = await SessionService.logoutEverywhere(userId);

      if (result.success) {
        console.log(`[AuthController][${traceId}] User ${userId} logged out from all devices. Count: ${result.deactivatedCount}`);
        
        return res.status(200).json({
          success: true,
          message: result.message,
          deactivatedCount: result.deactivatedCount,
          traceId
        });
      }

      return res.status(400).json({
        success: false,
        message: result.message,
        traceId
      });
    } catch (error) {
      console.error(`[AuthController][${traceId}] Logout everywhere error:`, error);
      return res.status(500).json({
        success: false,
        message: 'Error logging out from all devices',
        traceId
      });
    }
  },

  /**
   * Logout from Other Devices
   * Keeps current device logged in, logs out all others
   */
  logoutOtherDevices: async (req, res) => {
    const traceId = req.traceId || req.requestId || 'no-trace';
    
    try {
      const sessionId = req.sessionId || req.session_id;
      const userId = req.userId || req.user?.id;

      if (!sessionId || !userId) {
        return res.status(400).json({
          success: false,
          message: 'Session ID or User ID not found',
          traceId
        });
      }

      const result = await SessionService.logoutOtherDevices(userId, sessionId);

      if (result.success) {
        console.log(`[AuthController][${traceId}] User ${userId} logged out from other devices. Count: ${result.deactivatedCount}`);
        
        return res.status(200).json({
          success: true,
          message: result.message,
          deactivatedCount: result.deactivatedCount,
          traceId
        });
      }

      return res.status(400).json({
        success: false,
        message: result.message,
        traceId
      });
    } catch (error) {
      console.error(`[AuthController][${traceId}] Logout other devices error:`, error);
      return res.status(500).json({
        success: false,
        message: 'Error logging out from other devices',
        traceId
      });
    }
  },

  /**
   * Get Active Sessions
   * Returns list of active sessions on all devices
   */
  getSessions: async (req, res) => {
    const traceId = req.traceId || req.requestId || 'no-trace';
    
    try {
      const userId = req.userId || req.user?.id;

      if (!userId) {
        return res.status(401).json({
          success: false,
          message: 'User not authenticated',
          traceId
        });
      }

      const sessions = await SessionService.getUserSessions(userId);

      return res.status(200).json({
        success: true,
        data: sessions,
        count: sessions.length,
        traceId
      });
    } catch (error) {
      console.error(`[AuthController][${traceId}] Get sessions error:`, error);
      return res.status(500).json({
        success: false,
        message: 'Error fetching sessions',
        traceId
      });
    }
  },

  /**
   * Get Current User Info
   * Returns the authenticated user's profile data
   * Excludes password field
   */
  me: async (req, res) => {
    const traceId = req.traceId || req.requestId || 'no-trace';
    
    try {
      if (!req.user) {
        return res.status(401).json({
          success: false,
          message: 'Not authenticated',
          traceId
        });
      }

      // Fetch fresh user data from database
      const user = await UserRepo.getUserById(req.user.id);
      
      if (!user) {
        return res.status(404).json({
          success: false,
          message: 'User not found',
          traceId
        });
      }

      // Remove password from response
      const userObject = user.toJSON ? user.toJSON() : user;
      delete userObject.password;

      return res.status(200).json({
        success: true,
        data: userObject,
        traceId
      });
    } catch (error) {
      console.error(`[AuthController][${traceId}] Get user error:`, error);
      return res.status(500).json({
        success: false,
        message: 'Error fetching user information',
        traceId
      });
    }
  },

  /**
   * Get User Permissions
   * Returns role-based permissions for the authenticated user
   */
  getPermissions: async (req, res) => {
    const traceId = req.traceId || req.requestId || 'no-trace';
    
    try {
      if (!req.user) {
        return res.status(401).json({
          success: false,
          message: 'Not authenticated',
          traceId
        });
      }

      // Role-based permissions matrix
      const permissionsMap = {
        superadmin: [
          'USER_CREATE', 'USER_EDIT', 'USER_DELETE', 'USER_VIEW', 'USER_ACTIVATE',
          'ROLE_ASSIGN', 'ACCESS_MANAGE', 'SYSTEM_SETTINGS',
          'MATERIAL_MANAGE', 'PRODUCT_MANAGE', 'STOCK_MANAGE',
          'SALE_MANAGE', 'BILL_MANAGE', 'CUSTOMER_MANAGE',
          'VENDOR_MANAGE', 'CONVERSION_MANAGE', 'PRODUCTION_MANAGE',
          'EXPORT_DATA', 'BULK_OPERATIONS', 'VIEW_REPORTS'
        ],
        admin: [
          'USER_CREATE', 'USER_EDIT', 'USER_DELETE', 'USER_VIEW', 'USER_ACTIVATE',
          'ROLE_ASSIGN', 'ACCESS_MANAGE',
          'MATERIAL_MANAGE', 'PRODUCT_MANAGE', 'STOCK_MANAGE',
          'SALE_MANAGE', 'BILL_MANAGE', 'CUSTOMER_MANAGE',
          'VENDOR_MANAGE', 'CONVERSION_MANAGE', 'PRODUCTION_MANAGE',
          'EXPORT_DATA', 'VIEW_REPORTS'
        ],
        manager: [
          'USER_VIEW', 'USER_ACTIVATE',
          'MATERIAL_MANAGE', 'PRODUCT_MANAGE', 'STOCK_MANAGE',
          'SALE_MANAGE', 'BILL_MANAGE', 'CUSTOMER_MANAGE',
          'VENDOR_MANAGE', 'CONVERSION_MANAGE', 'PRODUCTION_MANAGE',
          'VIEW_REPORTS'
        ],
        staff: [
          'MATERIAL_VIEW', 'PRODUCT_VIEW', 'STOCK_VIEW',
          'SALE_CREATE', 'BILL_VIEW',
          'CUSTOMER_VIEW', 'VENDOR_VIEW'
        ],
        user: [
          'MATERIAL_VIEW', 'PRODUCT_VIEW',
          'SALE_CREATE'
        ]
      };

      const userPermissions = permissionsMap[req.user.role] || permissionsMap.user;

      return res.status(200).json({
        success: true,
        data: {
          role: req.user.role,
          email: req.user.email,
          permissions: userPermissions
        },
        traceId
      });
    } catch (error) {
      console.error(`[AuthController][${traceId}] Get permissions error:`, error);
      return res.status(500).json({
        success: false,
        message: 'Error fetching permissions',
        traceId
      });
    }
  },

  /**
   * Change Password
   * Allows authenticated user to change their password
   * Requires current password for verification
   */
  changePassword: async (req, res) => {
    const { currentPassword, newPassword } = req.body;
    const traceId = req.traceId || req.requestId || 'no-trace';
    
    try {
      // Validate input
      if (!currentPassword || !newPassword) {
        return res.status(400).json({
          success: false,
          message: 'Current password and new password are required',
          traceId
        });
      }

      if (!req.user) {
        return res.status(401).json({
          success: false,
          message: 'Not authenticated',
          traceId
        });
      }

      // Fetch user with password field
      const user = await UserRepo.getUserById(req.user.id);
      
      if (!user) {
        return res.status(404).json({
          success: false,
          message: 'User not found',
          traceId
        });
      }

      // Verify current password matches
      const isPasswordValid = await bcrypt.compare(currentPassword, user.password);
      
      if (!isPasswordValid) {
        return res.status(400).json({
          success: false,
          message: 'Current password is incorrect',
          traceId
        });
      }

      // Hash new password
      const hashedPassword = await bcrypt.hash(newPassword, 10);

      // Update password in database
      const result = await UserRepo.updateUser(req.user.id, { 
        password: hashedPassword,
        updatedBy: req.user.id
      });

      if (result.success) {
        console.log(`[AuthController][${traceId}] Password changed for user: ${req.user.email}`);
        return res.status(200).json({
          success: true,
          message: 'Password changed successfully',
          traceId
        });
      }

      return res.status(400).json({
        success: false,
        message: 'Failed to change password',
        traceId
      });
    } catch (error) {
      console.error(`[AuthController][${traceId}] Change password error:`, error);
      return res.status(500).json({
        success: false,
        message: 'Error changing password',
        traceId
      });
    }
  }
};

export default AuthController;
