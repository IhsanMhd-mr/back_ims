import express from 'express';
import UserController from '../controllers/user.controller.js';
import { authMiddleware, requireMinRole, ROLES } from '../middlewares/auth.middleware.js';
import { loginRateLimiter } from '../middlewares/security.middleware.js';

const router = express.Router();

// Public authentication endpoint (protected by brute-force rate limiter)
router.post('/login', loginRateLimiter, UserController.userLogin);

// Authenticated current-user profile check
router.get('/me', authMiddleware, UserController.me);

// Admin-managed user registration & administration
router.post('/register', authMiddleware, requireMinRole(ROLES.ADMIN), UserController.registerUser);
router.get('/getAllUsers', authMiddleware, requireMinRole(ROLES.ADMIN), UserController.getAllUsersForUser);
router.get('/getUser/:id', authMiddleware, UserController.getUserById);
router.put('/put/:id', authMiddleware, requireMinRole(ROLES.ADMIN), UserController.update);
router.patch('/status/:id/:params', authMiddleware, requireMinRole(ROLES.ADMIN), UserController.statusUpdate);
router.patch('/remove/:id', authMiddleware, requireMinRole(ROLES.ADMIN), UserController.remove);
router.delete('/admin_delete/:id', authMiddleware, requireMinRole(ROLES.SUPER_ADMIN), UserController.adminDelete);

export default router;
