import bcrypt from 'bcrypt';
import validator from 'validator';
import jwt from 'jsonwebtoken';
import config from '../config/env.js';
import UserRepo from '../repositories/user.repository.js';
import { normalizeRole } from '../middlewares/auth.middleware.js';

const signUserToken = (user) =>
  jwt.sign(
    {
      userId: user.id,
      role: user.role,
      normalizedRole: normalizeRole(user.role),
    },
    config.auth.jwtSecret,
    {
      algorithm: 'HS256',
      expiresIn: config.auth.jwtExpiresInSeconds,
    },
  );

const UserService = {
  validatorEmail: (email) => validator.isEmail(String(email || '').trim()),

  validatorPassword: (password) => typeof password === 'string' && password.trim().length >= 6,

  registerUser: async (email, password, firstName, lastName, contactNumber, role = 'user', extra = {}) => {
    try {
      const normalizedEmail = String(email || '').trim().toLowerCase();
      if (!normalizedEmail || !password || !firstName || !lastName || !contactNumber) {
        return {
          status: false,
          message: 'Email, password, first name, last name, and contact number are required!',
        };
      }

      if (!UserService.validatorEmail(normalizedEmail)) {
        return {
          status: false,
          message: 'Email is invalid!',
        };
      }

      if (!UserService.validatorPassword(password)) {
        return {
          status: false,
          message: 'Password must be at least 6 characters long!',
        };
      }

      const existingUser = await UserRepo.getUserByEmail(normalizedEmail);
      if (existingUser) {
        return {
          status: false,
          message: 'User with this email already exists!',
        };
      }

      const encryptedPw = await bcrypt.hash(password, config.auth.bcryptRounds);
      const created = await UserRepo.registerUser(
        normalizedEmail,
        encryptedPw,
        firstName,
        lastName,
        contactNumber,
        role,
        extra,
      );

      if (!created) {
        return { status: false, message: 'Failed to create user record' };
      }

      const user = await UserRepo.getUserByEmail(normalizedEmail);
      const token = signUserToken(user);

      return {
        status: true,
        message: 'User registered successfully',
        token,
        userId: user.id,
        email: user.email,
        role: user.role,
        normalizedRole: normalizeRole(user.role),
      };
    } catch (error) {
      return { status: false, message: error.message || 'Registration failed' };
    }
  },

  userLogin: async (email, password) => {
    const normalizedEmail = String(email || '').trim().toLowerCase();
    if (!normalizedEmail || !password) {
      return {
        status: false,
        message: 'Email and password are required!',
      };
    }

    const user = await UserRepo.getUserByEmail(normalizedEmail) || await UserRepo.getUserByEmail(String(email || '').trim());
    if (!user) {
      return {
        status: false,
        message: 'Invalid email or password!',
      };
    }

    const passwordMatch = await bcrypt.compare(String(password), user.password);
    if (!passwordMatch) {
      return {
        status: false,
        message: 'Invalid email or password!',
      };
    }

    const isAdminActive = user.admin_active !== false;
    const isStatusActive = String(user.status || 'ACTIVE').toUpperCase() === 'ACTIVE';
    const access = {
      access: isAdminActive && isStatusActive ? 'approved' : 'denied',
      adminActive: isAdminActive,
    };

    if (!isAdminActive || !isStatusActive) {
      return {
        status: false,
        message: 'Account Deactivated by Admin. Contact support!',
        access,
      };
    }

    const token = signUserToken(user);
    const safeUser = user.get ? user.get({ plain: true }) : { ...user };
    delete safeUser.password;
    safeUser.normalizedRole = normalizeRole(safeUser.role);

    return {
      status: true,
      message: 'Login Successfully!',
      token,
      access,
      user: safeUser,
    };
  },

  deleteUserById: async (userId) => {
    const result = await UserRepo.deleteUserById(userId);
    return result > 0;
  },

  getUserById: async (userId) => UserRepo.getUserById(userId),
};

export default UserService;
