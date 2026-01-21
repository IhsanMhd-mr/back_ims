import UserRepo from "../repositories/user.repository.js";
import bcrypt from "bcrypt";

/**
 * User Management Controller
 * Handles CRUD operations for user management with role-based access control
 */
const UserManagementController = {
  /**
   * Get all users with filtering, pagination and search
   * Admin/Manager can view all users
   */
  getAllUsers: async (req, res) => {
    try {
      const page = Number(req.query.page) || 1;
      const limit = Number(req.query.limit) || 20;
      const role = req.query.role || null;
      const status = req.query.status || null;
      const search = req.query.search || null;

      const result = await UserRepo.getAllUsersWithFilters({
        page,
        limit,
        role,
        status,
        search
      });

      if (result.success) {
        return res.status(200).json(result);
      }
      return res.status(400).json(result);
    } catch (err) {
      return res.status(500).json({ success: false, message: err.message });
    }
  },

  /**
   * Get user by ID
   * Admin/Manager can view any user, staff can view self
   */
  getUserById: async (req, res) => {
    try {
      const id = Number(req.params.id);
      if (!id) return res.status(400).json({ success: false, message: 'Invalid id' });

      // Check permission: staff can only view self
      if (req.user.role === 'staff' && req.user.id !== id) {
        return res.status(403).json({ 
          success: false, 
          message: 'You can only view your own profile' 
        });
      }

      const user = await UserRepo.getUserById(id);
      if (!user) {
        return res.status(404).json({ success: false, message: 'User not found' });
      }

      // Remove password from response
      const { password, ...userWithoutPassword } = user.toJSON();
      
      return res.status(200).json({ 
        success: true, 
        data: userWithoutPassword 
      });
    } catch (err) {
      return res.status(500).json({ success: false, message: err.message });
    }
  },

  /**
   * Create new user
   * Admin/Manager can create users with appropriate roles
   */
  createUser: async (req, res) => {
    try {
      const {
        email,
        password,
        firstName,
        lastName,
        contactNumber,
        nic,
        role = 'user'
      } = req.body;

      // Validate required fields
      if (!email || !password || !firstName || !lastName || !contactNumber) {
        return res.status(400).json({
          success: false,
          message: 'Missing required fields: email, password, firstName, lastName, contactNumber'
        });
      }

      // Role validation: managers cannot create admins
      if (req.user.role === 'manager' && ['admin', 'superadmin'].includes(role)) {
        return res.status(403).json({
          success: false,
          message: 'Managers cannot create admin users'
        });
      }

      // Check if user already exists
      const existingUser = await UserRepo.getUserByEmail(email);
      if (existingUser) {
        return res.status(400).json({
          success: false,
          message: 'User with this email already exists'
        });
      }

      // Hash password
      const hashedPassword = await bcrypt.hash(password, 10);

      // Create user
      const newUser = await UserRepo.registerUser(
        email,
        hashedPassword,
        firstName,
        lastName,
        contactNumber,
        role
      );

      if (newUser) {
        return res.status(201).json({
          success: true,
          message: 'User created successfully',
          data: { email, role }
        });
      }

      return res.status(400).json({
        success: false,
        message: 'Failed to create user'
      });
    } catch (err) {
      return res.status(500).json({ success: false, message: err.message });
    }
  },

  /**
   * Update user details
   * Admin can update any user, managers can update non-admins, users can update self
   */
  updateUser: async (req, res) => {
    try {
      const id = Number(req.params.id);
      if (!id) return res.status(400).json({ success: false, message: 'Invalid id' });

      const targetUser = await UserRepo.getUserById(id);
      if (!targetUser) {
        return res.status(404).json({ success: false, message: 'User not found' });
      }

      // Permission check
      const isAdmin = ['admin', 'superadmin'].includes(req.user.role);
      const isManager = req.user.role === 'manager';
      const isSelf = req.user.id === id;

      // Managers cannot update admins
      if (isManager && ['admin', 'superadmin'].includes(targetUser.role)) {
        return res.status(403).json({
          success: false,
          message: 'Managers cannot update admin users'
        });
      }

      // Staff can only update self
      if (!isAdmin && !isManager && !isSelf) {
        return res.status(403).json({
          success: false,
          message: 'You can only update your own profile'
        });
      }

      // Prepare update data
      const updateData = { ...req.body };
      updateData.updatedBy = req.user.id;

      // Remove sensitive fields that shouldn't be updated here
      delete updateData.password;
      delete updateData.role;
      delete updateData.admin_active;
      delete updateData.status;
      delete updateData.id;

      const result = await UserRepo.updateUser(id, updateData);
      
      if (result.success) {
        return res.status(200).json(result);
      }
      return res.status(400).json(result);
    } catch (err) {
      return res.status(500).json({ success: false, message: err.message });
    }
  },

  /**
   * Update user role
   * Admin only
   */
  updateUserRole: async (req, res) => {
    try {
      const id = Number(req.params.id);
      const { role } = req.body;

      if (!id || !role) {
        return res.status(400).json({
          success: false,
          message: 'User ID and role are required'
        });
      }

      // Only superadmin can modify admin roles
      const targetUser = await UserRepo.getUserById(id);
      if (!targetUser) {
        return res.status(404).json({ success: false, message: 'User not found' });
      }

      if (req.user.role !== 'superadmin' && ['admin', 'superadmin'].includes(targetUser.role)) {
        return res.status(403).json({
          success: false,
          message: 'Only superadmin can modify admin roles'
        });
      }

      const result = await UserRepo.updateUserRole(id, role, req.user.id);
      
      if (result.success) {
        return res.status(200).json(result);
      }
      return res.status(400).json(result);
    } catch (err) {
      return res.status(500).json({ success: false, message: err.message });
    }
  },

  /**
   * Activate user
   * Admin/Manager only
   */
  activateUser: async (req, res) => {
    try {
      const id = Number(req.params.id);
      if (!id) return res.status(400).json({ success: false, message: 'Invalid id' });

      const targetUser = await UserRepo.getUserById(id);
      if (!targetUser) {
        return res.status(404).json({ success: false, message: 'User not found' });
      }

      // Managers cannot activate/deactivate admins
      if (req.user.role === 'manager' && ['admin', 'superadmin'].includes(targetUser.role)) {
        return res.status(403).json({
          success: false,
          message: 'Managers cannot modify admin accounts'
        });
      }

      const result = await UserRepo.toggleUserActivation(id, true, req.user.id);
      
      if (result.success) {
        return res.status(200).json(result);
      }
      return res.status(400).json(result);
    } catch (err) {
      return res.status(500).json({ success: false, message: err.message });
    }
  },

  /**
   * Deactivate user
   * Admin/Manager only
   */
  deactivateUser: async (req, res) => {
    try {
      const id = Number(req.params.id);
      if (!id) return res.status(400).json({ success: false, message: 'Invalid id' });

      // Prevent self-deactivation
      if (req.user.id === id) {
        return res.status(400).json({
          success: false,
          message: 'You cannot deactivate your own account'
        });
      }

      const targetUser = await UserRepo.getUserById(id);
      if (!targetUser) {
        return res.status(404).json({ success: false, message: 'User not found' });
      }

      // Managers cannot activate/deactivate admins
      if (req.user.role === 'manager' && ['admin', 'superadmin'].includes(targetUser.role)) {
        return res.status(403).json({
          success: false,
          message: 'Managers cannot modify admin accounts'
        });
      }

      const result = await UserRepo.toggleUserActivation(id, false, req.user.id);
      
      if (result.success) {
        return res.status(200).json(result);
      }
      return res.status(400).json(result);
    } catch (err) {
      return res.status(500).json({ success: false, message: err.message });
    }
  },

  /**
   * Update user status (ACTIVE, INACTIVE, PENDING, etc.)
   * Admin only
   */
  updateUserStatus: async (req, res) => {
    try {
      const id = Number(req.params.id);
      const status = req.params.status || req.body.status;
      
      if (!id || !status) {
        return res.status(400).json({
          success: false,
          message: 'User ID and status are required'
        });
      }

      const validStatuses = ['ACTIVE', 'INACTIVE', 'PENDING', 'SUSPENDED', 'DELETED'];
      if (!validStatuses.includes(status.toUpperCase())) {
        return res.status(400).json({
          success: false,
          message: `Invalid status. Valid values: ${validStatuses.join(', ')}`
        });
      }

      const result = await UserRepo.updateUserStatus(id, status.toUpperCase());
      
      if (result.success) {
        return res.status(200).json(result);
      }
      return res.status(400).json(result);
    } catch (err) {
      return res.status(500).json({ success: false, message: err.message });
    }
  },

  /**
   * Soft delete user
   * Admin only
   */
  deleteUser: async (req, res) => {
    try {
      const id = Number(req.params.id);
      if (!id) return res.status(400).json({ success: false, message: 'Invalid id' });

      // Prevent self-deletion
      if (req.user.id === id) {
        return res.status(400).json({
          success: false,
          message: 'You cannot delete your own account'
        });
      }

      const targetUser = await UserRepo.getUserById(id);
      if (!targetUser) {
        return res.status(404).json({ success: false, message: 'User not found' });
      }

      // Only superadmin can delete admins
      if (req.user.role !== 'superadmin' && ['admin', 'superadmin'].includes(targetUser.role)) {
        return res.status(403).json({
          success: false,
          message: 'Only superadmin can delete admin accounts'
        });
      }

      const result = await UserRepo.deleteUser(id, req.user.id);
      
      if (result.success) {
        return res.status(200).json(result);
      }
      return res.status(400).json(result);
    } catch (err) {
      return res.status(500).json({ success: false, message: err.message });
    }
  },

  /**
   * Permanently delete user
   * Superadmin only
   */
  permanentDeleteUser: async (req, res) => {
    try {
      const id = Number(req.params.id);
      if (!id) return res.status(400).json({ success: false, message: 'Invalid id' });

      // Prevent self-deletion
      if (req.user.id === id) {
        return res.status(400).json({
          success: false,
          message: 'You cannot delete your own account'
        });
      }

      const result = await UserRepo.hardDeleteUser(id);
      
      if (result.success) {
        return res.status(200).json(result);
      }
      return res.status(400).json(result);
    } catch (err) {
      return res.status(500).json({ success: false, message: err.message });
    }
  },

  /**
   * Bulk update user status
   * Admin only
   */
  bulkUpdateStatus: async (req, res) => {
    try {
      const { userIds, status } = req.body;

      if (!userIds || !Array.isArray(userIds) || userIds.length === 0) {
        return res.status(400).json({
          success: false,
          message: 'userIds array is required'
        });
      }

      if (!status) {
        return res.status(400).json({
          success: false,
          message: 'status is required'
        });
      }

      // Prevent updating self
      if (userIds.includes(req.user.id)) {
        return res.status(400).json({
          success: false,
          message: 'Cannot bulk update your own account'
        });
      }

      const result = await UserRepo.bulkUpdateStatus(userIds, status, req.user.id);
      
      if (result.success) {
        return res.status(200).json(result);
      }
      return res.status(400).json(result);
    } catch (err) {
      return res.status(500).json({ success: false, message: err.message });
    }
  },

  /**
   * Get user statistics
   * Admin/Manager only
   */
  getUserStats: async (req, res) => {
    try {
      const result = await UserRepo.getUsers({ 
        page: 1, 
        limit: 1000, 
        filters: {} 
      });

      if (!result.success) {
        return res.status(400).json(result);
      }

      const users = result.data;
      const stats = {
        total: users.length,
        active: users.filter(u => u.status === 'ACTIVE').length,
        inactive: users.filter(u => u.status === 'INACTIVE').length,
        deleted: users.filter(u => u.status === 'DELETED').length,
        byRole: {
          admin: users.filter(u => u.role === 'admin').length,
          manager: users.filter(u => u.role === 'manager').length,
          staff: users.filter(u => u.role === 'staff').length,
          user: users.filter(u => u.role === 'user').length
        }
      };

      return res.status(200).json({
        success: true,
        data: stats
      });
    } catch (err) {
      return res.status(500).json({ success: false, message: err.message });
    }
  }
};

export default UserManagementController;
