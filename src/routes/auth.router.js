import express from 'express';
import AuthController from '../controllers/auth.controller.js';
import { authenticate } from '../middleware/auth.middleware.js';
import { attachPermissions } from '../middleware/access.middleware.js';

const router = express.Router();

// Public routes
router.post('/login', AuthController.login);

// Protected routes
router.post('/logout', authenticate, AuthController.logout);
router.get('/me', authenticate, AuthController.me);
router.get('/me/permissions', authenticate, attachPermissions, AuthController.getPermissions);

// Admin routes
router.post('/register', authenticate, AuthController.register);

export default router;
