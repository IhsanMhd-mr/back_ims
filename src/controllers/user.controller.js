import config from '../config/env.js';
import UserService from '../services/user.service.js';
import UserRepo from '../repositories/user.repository.js';
import { User } from '../models/user.model.js';
import { normalizeRole, invalidateUserAuthCache, ROLES } from '../middlewares/auth.middleware.js';
import logger from '../utils/logger.js';

const canManageTargetRole = (actorNormalizedRole, targetRole) => {
  const normalizedTarget = normalizeRole(targetRole);
  if (normalizedTarget === ROLES.SUPER_ADMIN && actorNormalizedRole !== ROLES.SUPER_ADMIN) {
    return false;
  }
  return true;
};

const UserController = {
  me: async (req, res) => {
    if (!req.user) {
      return res.status(401).json({ success: false, code: 'AUTH_REQUIRED', message: 'Authentication required' });
    }
    return res.status(200).json({
      success: true,
      data: req.user,
    });
  },

  registerUser: async (req, res) => {
    try {
      const {
        email,
        password,
        first_name,
        firstName,
        last_name,
        lastName,
        contact_number,
        contactNumber,
        nic,
        role,
        status,
        supervisor_code,
      } = req.body || {};

      const requestedRole = role || 'user';
      if (req.user && !canManageTargetRole(req.user.normalizedRole, requestedRole)) {
        return res.status(403).json({
          response_code: 403,
          success: false,
          code: 'FORBIDDEN_ROLE_ASSIGNMENT',
          message: 'Only SUPER_ADMIN can create a SUPER_ADMIN account',
        });
      }

      // If unauthenticated bootstrap registration was attempted, disallow elevated roles
      if (!req.user && normalizeRole(requestedRole) !== ROLES.USER) {
        return res.status(403).json({
          response_code: 403,
          success: false,
          code: 'FORBIDDEN_ROLE_ASSIGNMENT',
          message: 'Elevated roles require an authenticated administrator',
        });
      }

      let normalizedSupervisorCode;
      if (supervisor_code !== undefined && supervisor_code !== null && String(supervisor_code).trim() !== '') {
        const trimmedCode = String(supervisor_code).trim();
        if (!/^\d{5}$/.test(trimmedCode)) {
          return res.status(400).json({
            response_code: 400,
            success: false,
            code: 'INVALID_SUPERVISOR_CODE',
            message: 'Supervisor code must be exactly 5 digits',
          });
        }
        if (![ROLES.ADMIN, ROLES.SUPER_ADMIN].includes(normalizeRole(requestedRole))) {
          return res.status(400).json({
            response_code: 400,
            success: false,
            code: 'INVALID_SUPERVISOR_CODE_ROLE',
            message: 'Supervisor code can only be assigned to ADMIN or SUPER_ADMIN users',
          });
        }
        normalizedSupervisorCode = trimmedCode;
      }

      const result = await UserService.registerUser(
        email,
        password,
        first_name ?? firstName,
        last_name ?? lastName,
        contact_number ?? contactNumber,
        requestedRole,
        {
          nic,
          status,
          createdBy: req.user?.id || null,
          ...(normalizedSupervisorCode !== undefined ? { supervisor_code: normalizedSupervisorCode } : {}),
        },
      );

      if (result.status) {
        return res.status(200).json({
          response_code: 200,
          success: true,
          message: result.message,
          user: {
            userId: result.userId,
            email: result.email,
            role: result.role,
            normalizedRole: result.normalizedRole,
          },
          token: result.token,
        });
      }

      return res.status(400).json({
        response_code: 400,
        success: false,
        message: result.message,
      });
    } catch (error) {
      logger.error('Error registering user', { error });
      return res.status(500).json({
        response_code: 500,
        success: false,
        message: 'Error occurred while registering user',
      });
    }
  },

  userLogin: async (req, res) => {
    const { email, password } = req.body || {};
    try {
      const result = await UserService.userLogin(email, password);
      if (result.status) {
        return res.status(200).json({
          response_code: 200,
          success: true,
          message: result.message,
          token: result.token,
          access: result.access,
          role: result.user.role,
          normalizedRole: result.user.normalizedRole,
          user: result.user,
        });
      }

      return res.status(401).json({
        response_code: 401,
        success: false,
        message: result.message,
        access: result.access,
      });
    } catch (error) {
      logger.error('Login error', { error });
      return res.status(500).json({
        response_code: 500,
        success: false,
        message: 'Authentication service error',
      });
    }
  },

  getUserById: async (req, res) => {
    try {
      const id = Number(req.params.id);
      if (!id) return res.status(400).json({ success: false, message: 'Invalid id' });

      const isSelf = req.user?.id === id;
      const isAdmin = req.user && [ROLES.ADMIN, ROLES.SUPER_ADMIN].includes(req.user.normalizedRole);
      if (!isSelf && !isAdmin) {
        return res.status(403).json({ success: false, code: 'FORBIDDEN', message: 'Insufficient permissions' });
      }

      const result = await UserRepo.getUserById(id);
      if (!result) return res.status(404).json({ success: false, message: 'User not found' });
      return res.status(200).json({ success: true, data: result });
    } catch (err) {
      logger.error('getUserById error', { error: err });
      return res.status(500).json({
        success: false,
        message: config.env.isStrictSecurity ? 'Failed to fetch user' : err.message,
      });
    }
  },

  getAllUsersForUser: async (req, res) => {
    try {
      const page = Number(req.query.page) || 1;
      const limit = Number(req.query.limit) || 20;
      const filters = {};
      if (req.query.status) filters.status = req.query.status;
      if (req.query.role) filters.role = req.query.role;
      const result = await UserRepo.getUsers({ page, limit, filters });
      if (result.success) return res.status(200).json(result);
      return res.status(400).json(result);
    } catch (err) {
      logger.error('getAllUsers error', { error: err });
      return res.status(500).json({
        success: false,
        message: config.env.isStrictSecurity ? 'Failed to list users' : err.message,
      });
    }
  },

  update: async (req, res) => {
    try {
      const id = Number(req.params.id);
      if (!id) return res.status(400).json({ success: false, message: 'Invalid id' });

      const targetUser = await UserRepo.getUserById(id);
      if (!targetUser) return res.status(404).json({ success: false, message: 'User not found' });

      if (req.user && !canManageTargetRole(req.user.normalizedRole, targetUser.role)) {
        return res.status(403).json({
          success: false,
          code: 'FORBIDDEN',
          message: 'Only SUPER_ADMIN can modify a SUPER_ADMIN account',
        });
      }

      const payload = { ...(req.body || {}) };
      if (payload.role && req.user && !canManageTargetRole(req.user.normalizedRole, payload.role)) {
        return res.status(403).json({
          success: false,
          code: 'FORBIDDEN_ROLE_ASSIGNMENT',
          message: 'Only SUPER_ADMIN can assign the SUPER_ADMIN role',
        });
      }

      const effectiveRole = normalizeRole(payload.role || targetUser.role);
      const isSupervisorEligible = [ROLES.ADMIN, ROLES.SUPER_ADMIN].includes(effectiveRole);
      if (payload.supervisor_code !== undefined) {
        if (payload.supervisor_code === null || String(payload.supervisor_code).trim() === '') {
          payload.supervisor_code = null;
        } else {
          const trimmedCode = String(payload.supervisor_code).trim();
          if (!/^\d{5}$/.test(trimmedCode)) {
            return res.status(400).json({
              success: false,
              code: 'INVALID_SUPERVISOR_CODE',
              message: 'Supervisor code must be exactly 5 digits',
            });
          }
          if (!isSupervisorEligible) {
            return res.status(400).json({
              success: false,
              code: 'INVALID_SUPERVISOR_CODE_ROLE',
              message: 'Supervisor code can only be assigned to ADMIN or SUPER_ADMIN users',
            });
          }
          payload.supervisor_code = trimmedCode;
        }
      } else if (payload.role && !isSupervisorEligible) {
        payload.supervisor_code = null;
      }

      if (req.user?.id) payload.updatedBy = req.user.id;

      const result = await UserRepo.updateUser(id, payload);
      invalidateUserAuthCache(id);
      if (result.success) return res.status(200).json(result);
      if (result.message === 'User not found') return res.status(404).json(result);
      return res.status(400).json(result);
    } catch (err) {
      logger.error('update user error', { error: err });
      return res.status(500).json({
        success: false,
        message: config.env.isStrictSecurity ? 'Failed to update user' : err.message,
      });
    }
  },

  statusUpdate: async (req, res) => {
    try {
      const id = Number(req.params.id);
      const statusParam = req.params.params;
      if (!id || !statusParam) return res.status(400).json({ success: false, message: 'Invalid parameters' });

      const targetUser = await UserRepo.getUserById(id);
      if (!targetUser) return res.status(404).json({ success: false, message: 'User not found' });

      if (req.user && !canManageTargetRole(req.user.normalizedRole, targetUser.role)) {
        return res.status(403).json({
          success: false,
          code: 'FORBIDDEN',
          message: 'Only SUPER_ADMIN can change status of a SUPER_ADMIN account',
        });
      }

      const status = String(statusParam);
      const result = await UserRepo.updateUserStatus(id, status);
      invalidateUserAuthCache(id);
      if (result.success) return res.status(200).json(result);
      if (result.message === 'User not found') return res.status(404).json(result);
      return res.status(400).json(result);
    } catch (err) {
      logger.error('statusUpdate user error', { error: err });
      return res.status(500).json({
        success: false,
        message: config.env.isStrictSecurity ? 'Failed to update user status' : err.message,
      });
    }
  },

  remove: async (req, res) => {
    try {
      const id = Number(req.params.id);
      if (!id) return res.status(400).json({ success: false, message: 'Invalid id' });
      if (req.user?.id === id) {
        return res.status(400).json({ success: false, message: 'Cannot deactivate your own active account' });
      }

      const targetUser = await UserRepo.getUserById(id);
      if (!targetUser) return res.status(404).json({ success: false, message: 'User not found' });

      if (req.user && !canManageTargetRole(req.user.normalizedRole, targetUser.role)) {
        return res.status(403).json({
          success: false,
          code: 'FORBIDDEN',
          message: 'Only SUPER_ADMIN can remove a SUPER_ADMIN account',
        });
      }

      const deletedBy = req.user?.id ?? req.body?.deletedBy ?? req.query?.deletedBy ?? null;
      const result = await UserRepo.deleteUser(id, deletedBy);
      invalidateUserAuthCache(id);
      if (result.success) return res.status(200).json(result);
      if (result.message === 'User not found') return res.status(404).json(result);
      return res.status(400).json(result);
    } catch (err) {
      logger.error('remove user error', { error: err });
      return res.status(500).json({
        success: false,
        message: config.env.isStrictSecurity ? 'Failed to remove user' : err.message,
      });
    }
  },

  adminDelete: async (req, res) => {
    try {
      const id = Number(req.params.id);
      if (!id) return res.status(400).json({ success: false, message: 'Invalid id' });
      if (req.user?.id === id) {
        return res.status(400).json({ success: false, message: 'Cannot permanently delete your own account' });
      }

      const result = await UserRepo.hardDeleteUser(id);
      invalidateUserAuthCache(id);
      if (result.success) return res.status(200).json(result);
      if (result.message === 'User not found') return res.status(404).json(result);
      return res.status(400).json(result);
    } catch (err) {
      logger.error('adminDelete user error', { error: err });
      return res.status(500).json({
        success: false,
        message: config.env.isStrictSecurity ? 'Failed to delete user' : err.message,
      });
    }
  },

  // Gate registration: requires ADMIN/SUPER_ADMIN unless public registration is explicitly enabled
  registerGate: async (req, res, next) => {
    if (config.auth.allowPublicRegistration) {
      const userCount = await User.count();
      if (userCount === 0) return next();
    }
    return next('route');
  },
};

export default UserController;
