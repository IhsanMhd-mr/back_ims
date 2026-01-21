import express from 'express';
import UserManagementController from '../controllers/user-management.controller.js';
import { authenticate, requireAdmin, requireManager } from '../middlewares/role.middleware.js';

const router = express.Router();

/**
 * User Management Routes
 * Protected with role-based access control
 * 
 * Role Hierarchy:
 * - superadmin: Full access to all operations
 * - admin: Full access except modifying other admins
 * - manager: Can manage staff and users, cannot manage admins
 * - staff: Can only view and update own profile
 * - user: Basic access
 */

// ====================
// Public/Stats Routes
// ====================

// Get user statistics (Admin/Manager only)
router.get('/stats', authenticate, requireManager, UserManagementController.getUserStats);

// ====================
// User Listing Routes
// ====================

// Get all users with filters (Admin/Manager can view all, staff can view self)
router.get('/users', authenticate, requireManager, UserManagementController.getAllUsers);

// Get user by ID (Admin/Manager can view any, staff can view self)
router.get('/users/:id', authenticate, UserManagementController.getUserById);

// ====================
// User Creation Route
// ====================

// Create new user (Admin/Manager only)
router.post('/users', authenticate, requireManager, UserManagementController.createUser);

// ====================
// User Update Routes
// ====================

// Update user details (Admin can update any, manager can update non-admins, users update self)
router.put('/users/:id', authenticate, UserManagementController.updateUser);

// Update user role (Admin only)
router.patch('/users/:id/role', authenticate, requireAdmin, UserManagementController.updateUserRole);

// Update user status (Admin only)
router.patch('/users/:id/status', authenticate, requireAdmin, UserManagementController.updateUserStatus);
router.patch('/users/:id/status/:status', authenticate, requireAdmin, UserManagementController.updateUserStatus);

// ====================
// Access Management Routes
// ====================

// Activate user (Admin/Manager only)
router.patch('/users/:id/activate', authenticate, requireManager, UserManagementController.activateUser);

// Deactivate user (Admin/Manager only)
router.patch('/users/:id/deactivate', authenticate, requireManager, UserManagementController.deactivateUser);

// ====================
// User Deletion Routes
// ====================

// Soft delete user (Admin only)
router.delete('/users/:id', authenticate, requireAdmin, UserManagementController.deleteUser);

// Permanent delete user (Superadmin only - requires superadmin role check)
router.delete('/users/:id/permanent', authenticate, requireAdmin, UserManagementController.permanentDeleteUser);

// ====================
// Bulk Operations Routes
// ====================

// Bulk update user status (Admin only)
router.post('/users/bulk/status', authenticate, requireAdmin, UserManagementController.bulkUpdateStatus);

export default router;
