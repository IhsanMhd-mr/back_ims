import bcrypt from "bcrypt";
import validator from "validator";
import { User } from "../models/user.model.js"
import { ItemSale } from "../models/item-sale.model.js"
import { Bill } from "../models/bill.model.js"
import sequelize from "../config/db.js"
import { Op } from 'sequelize';

const UserRepo = {
  getUserx: async (userId) => { // to create tables only
    try {
      const result1 = await ItemSale.findAll({});
      const result2 = await Bill.findAll({});
      return { result1, result2 };
    } catch (error) {
      throw error;
    }
  },

  registerUser: async (email, username, password, firstName, lastName, contactNumber, role) => {
    try {
      const result = await User.create({
        email: email,
        username: username || null,
        password: password,
        first_name: firstName,
        last_name: lastName,
        contact_number: contactNumber,
        role: role
      });

      // If username wasn't provided, generate one using firstName and id to ensure uniqueness
      if ((!result.username || result.username === null) && firstName) {
        const base = String(firstName || 'user').toLowerCase().trim().replace(/\s+/g, '_').replace(/[^\w\-]/g, '');
        const genUsername = `${base}_${result.id}`;
        await result.update({ username: genUsername });
      }

      // Return the created user instance for further processing
      return result;
    } catch (error) {
      throw error;
    }
  },

  getUserById: async (userId) => {
    try {
      const result = await User.findOne({
        where: {
          id: userId,
        },
      });
      return result;
    } catch (error) {
      throw error;
    }
  },

  getUserByEmail: async (email) => {
    try {
      const result = await User.findOne({
        where: { email: email },
      });
      return result;
    } catch (error) {
      throw error;
    }
  },

  // Find user by email OR username depending on identifier format
  getUserByIdentifier: async (identifier) => {
    try {
      if (!identifier) return null;
      const where = validator.isEmail(identifier)
        ? { email: identifier }
        : { username: identifier };
      const result = await User.findOne({ where });
      return result;
    } catch (error) {
      throw error;
    }
  },

  getUsers: async ({ page = 1, limit = 20, filters = {}, order = [['createdAt', 'DESC']] } = {}) => {
    try {
      const offset = (page - 1) * limit;
      const where = { ...filters };
      const { rows: data, count: total } = await User.findAndCountAll({
        where,
        order,
        limit,
        offset
      });
      return {
        success: true,
        data,
        meta: {
          total,
          page,
          limit,
          pages: Math.ceil(total / limit)
        }
      };
    } catch (error) {
      return { success: false, message: error.message };
    }
  },

  updateUser: async (id, updateData) => {
    try {
      const user = await User.findByPk(id);
      if (!user) return { success: false, message: 'User not found' };
      await user.update(updateData);
      return { success: true, data: user, message: 'User updated successfully' };
    } catch (error) {
      return { success: false, message: error.message };
    }
  },

  updateUserStatus: async (id, status) => {
    try {
      const user = await User.findByPk(id);
      if (!user) return { success: false, message: 'User not found' };
      await user.update({ status });
      return { success: true, data: user, message: 'User status updated successfully' };
    } catch (error) {
      return { success: false, message: error.message };
    }
  },

  // Soft-delete: sets status='DELETED' and lets paranoid handle deletedAt if needed
  deleteUser: async (id, deletedBy = null) => {
    try {
      const user = await User.findByPk(id);
      if (!user) return { success: false, message: 'User not found' };
      await user.update({ status: 'DELETED', deletedBy });
      await user.destroy(); // with paranoid:true it sets deletedAt
      return { success: true, message: 'User soft-deleted successfully' };
    } catch (error) {
      return { success: false, message: error.message };
    }
  },

  // Hard delete for admin
  hardDeleteUser: async (id) => {
    try {
      const user = await User.findByPk(id, { paranoid: false });
      if (!user) return { success: false, message: 'User not found' };
      await user.destroy({ force: true });
      return { success: true, message: 'User permanently deleted' };
    } catch (error) {
      return { success: false, message: error.message };
    }
  },

  // Activate/Deactivate user (for admin)
  toggleUserActivation: async (id, isActive, updatedBy = null) => {
    try {
      const user = await User.findByPk(id);
      if (!user) return { success: false, message: 'User not found' };
      
      const updates = {
        admin_active: isActive,
        status: isActive ? 'ACTIVE' : 'INACTIVE',
        updatedBy
      };
      
      await user.update(updates);
      return { 
        success: true, 
        data: user, 
        message: `User ${isActive ? 'activated' : 'deactivated'} successfully` 
      };
    } catch (error) {
      return { success: false, message: error.message };
    }
  },

  // Get all users with role filtering and search
  getAllUsersWithFilters: async ({ page = 1, limit = 20, role = null, status = null, search = null }) => {
    try {
      const offset = (page - 1) * limit;
      const where = {};
      
      if (role) where.role = role;
      if (status) where.status = status;
      if (search) {
        where[Op.or] = [
          { first_name: { [Op.like]: `%${search}%` } },
          { last_name: { [Op.like]: `%${search}%` } },
          { email: { [Op.like]: `%${search}%` } },
          { contact_number: { [Op.like]: `%${search}%` } }
        ];
      }

      const { rows: data, count: total } = await User.findAndCountAll({
        where,
        attributes: { exclude: ['password'] },
        order: [['createdAt', 'DESC']],
        limit,
        offset
      });

      return {
        success: true,
        data,
        meta: {
          total,
          page,
          limit,
          pages: Math.ceil(total / limit)
        }
      };
    } catch (error) {
      return { success: false, message: error.message };
    }
  },

  // Update user role (admin only)
  updateUserRole: async (id, newRole, updatedBy = null) => {
    try {
      const user = await User.findByPk(id);
      if (!user) return { success: false, message: 'User not found' };
      
      const validRoles = ['user', 'staff', 'manager', 'admin', 'superadmin'];
      if (!validRoles.includes(newRole)) {
        return { success: false, message: 'Invalid role' };
      }

      await user.update({ role: newRole, updatedBy });
      return { 
        success: true, 
        data: user, 
        message: 'User role updated successfully' 
      };
    } catch (error) {
      return { success: false, message: error.message };
    }
  },

  // Bulk operations for user management
  bulkUpdateStatus: async (userIds, status, updatedBy = null) => {
    try {
      const result = await User.update(
        { status, updatedBy },
        { where: { id: userIds } }
      );
      return { 
        success: true, 
        message: `${result[0]} users updated`,
        count: result[0]
      };
    } catch (error) {
      return { success: false, message: error.message };
    }
  }
}


export default UserRepo;
