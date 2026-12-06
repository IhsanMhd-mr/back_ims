import userRouter from '../../routes/user.router.js';
import UserRepo from '../../repositories/user.repository.js';
import authMiddleware from '../../middlewares/auth.middleware.js';

export const authUsersModule = {
  name: 'auth-users',
  foundational: true,
  dependsOn: [],

  async initialize() {
    return {
      getUserById: (id) => UserRepo.getUserById(id),
      authMiddleware,
    };
  },

  registerRoutes(app) {
    app.use('/users', userRouter);
  },
};

export default authUsersModule;
