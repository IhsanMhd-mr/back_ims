import userRouter from '../../routes/user.router.js';
import UserRepo from '../../repositories/user.repository.js';
import { User } from '../../models/user.model.js';
import authMiddleware from '../../middlewares/auth.middleware.js';

export const authUsersModule = {
  name: 'auth-users',
  foundational: true,
  dependsOn: [],

  async initialize() {
    return {
      getUserById: (id) => UserRepo.getUserById(id),
      async getUsersSummaryByIds(ids = [], options = {}) {
        const uniqueIds = [
          ...new Set(
            (ids || [])
              .map((v) => Number(v))
              .filter((n) => Number.isInteger(n) && n > 0),
          ),
        ];
        const map = new Map();
        if (uniqueIds.length === 0) return map;

        const users = await User.findAll({
          where: { id: uniqueIds },
          attributes: ['id', 'email', 'first_name', 'last_name', 'role', 'status'],
          paranoid: false,
          ...(options.transaction ? { transaction: options.transaction } : {}),
        });

        for (const u of users) {
          const fullName = [u.first_name, u.last_name].filter(Boolean).join(' ').trim();
          map.set(Number(u.id), {
            id: Number(u.id),
            email: u.email,
            first_name: u.first_name,
            last_name: u.last_name,
            full_name: fullName || u.email,
            role: u.role,
            status: u.status,
          });
        }
        return map;
      },
      authMiddleware,
    };
  },

  registerRoutes(app) {
    app.use('/users', userRouter);
  },
};

export default authUsersModule;
