import UserRepo from "../repositories/user.repository.js"
// import AdminRepo from "../Repositories/adminRepository.js"
import bcrypt from "bcrypt";
import validator from "validator";
import { generateAccessToken } from "../utils/jwt.util.js";
// import nodemailer from 'nodemailer';
// import * as fireBaseService from "../Services/firebase.service.js";

const UserService = {

  validatorEmail: (email) => {
    return validator.isEmail(email);
  },
  validatorPassword: (password) => {
    const passwordRegex = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[@$!%*?&])[A-Za-z\d@$!%*?&]{8,10}$/;
    return passwordRegex.test(password);
  },
  //user registration 
  registerUser: async (email, username, password, firstName, lastName, contactNumber, role) => {
    try {
      // Basic required field validation
      if (!email || !password) {
        return { status: false, message: 'Email and password are required' };
      }

      if (!UserService.validatorEmail(email)) {
        return { status: false, message: 'Email is invalid' };
      }
      // const existingAdmin = await AdminRepo.getAdminByEmail(email);
      // if (existingAdmin) {
      //   return {
      //     status: false,
      //     message: 'Email already exists!'
      //   };
      // }
      // Check email uniqueness
      const existingUser = await UserRepo.getUserByEmail(email);
      if (existingUser) return { status: false, message: 'User with this email already exists!' };

      // Check username uniqueness (if provided)
      if (username) {
        const existingByUsername = await UserRepo.getUserByIdentifier(username);
        if (existingByUsername) return { status: false, message: 'Username already taken' };
      }

      // Hash password
      const encrypted_pw = await bcrypt.hash(password, 10);
      console.log(`---<<<<<< Generated encrypted password >>>>>---\n        encrypted_pw: ${encrypted_pw}\n        `);

      const createdUser = await UserRepo.registerUser(email, username, encrypted_pw, firstName, lastName, contactNumber, role);
      if (createdUser) {
        // Token generated for registration
        const user = createdUser; // repository now returns the created user
        // Use centralized token generator
        const token = generateAccessToken({ user_id: user.id });
        
        return {
          status: true,
          message: 'User registered successfully',
          token: token,
          userId: user.id,
          jobTitle: user.jobTitle,
          user: user
        };
      }

    } catch (error) {
      return { status: false, message: error.message };
    }
  },



  userLogin: async (identifier, password) => {
    try {
      const user = await UserRepo.getUserByIdentifier(identifier);
      if (!user) {
        return {
          status: false,
          message: 'User data not found!',
        };
      }

      const passwordMatch = await bcrypt.compare(password, user.password);

      if (!passwordMatch) {
        return {
          status: false,
          message: 'Incorrect password!',
        };
      } else {
        //token generated for login
        if (user) {
          const token = generateAccessToken({ user_id: user.id });

          // Use user record to determine admin_active status
          const access = {
            access: user.admin_active === false ? 'denied' : 'approved',
            adminActive: user.admin_active,
          };

          if (!user.admin_active) {
            return {
              status: false,
              message: `Account Deactivated by Admin. Contact support!`,
              access: access,
              user: user,
            };
          }

          return {
            status: true,
            message: 'Login Successfully!',
            token: token,
            access: access,
            user: user,
          };
        } else {
          return {
            status: false,
            message: 'Token generate error',
          }
        }

      }
    } catch (error) {
      throw error;
    }
  },

  deleteUserById: async (userId) => {
    try {
      const result = await UserRepo.deleteUserById(userId);
      return result > 0;
    } catch (error) {
      throw error;
    }
  },
  getUserById: async (userId) => {
    try {
      const user = await UserRepo.getUserById(userId);
      return user;
    } catch (error) {
      throw error;
    }
  },




}

export default UserService;