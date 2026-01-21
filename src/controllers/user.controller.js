import UserService from "../services/user.service.js";
import UserRepo from "../repositories/user.repository.js";

const UserController = {
  registerUser: async (req, res) => {
    try {
      console.log('[UserController] ===>>>--     :', req.body);
      // Support both camelCase and snake_case incoming payloads and include username/nic
      const username = req.body.username || req.body.user_name || req.body.userName || null;
      const email = req.body.email || null;
      const password = req.body.password || null;
      const firstName = req.body.firstName || req.body.first_name || null;
      const lastName = req.body.lastName || req.body.last_name || null;
      const contactNumber = req.body.contactNumber || req.body.contact_number || null;
      const nic = req.body.nic || req.body.NIC || null;
      const gender = req.body.gender || null;
      const role = req.body.role || 'user';

      console.log(`[UserController] Register user request: 
        user_id=${req.body.user_id || ''},
        username=${username},
        email=${email}, 
        firstName=${firstName}, 
        lastName=${lastName}, 
        contactNumber=${contactNumber}, 
        nic=${nic},
        gender=${gender}, 
        role=${role}`);

      // Call service with correct parameter order: (email, username, password, firstName, lastName, contactNumber, role)
      const result = await UserService.registerUser(email, username, password, firstName, lastName, contactNumber, role);
      if (result.status) {
        res.status(200).json({
          response_code: 200,
          success: true,
          message: result.message,
          user: { userId: result.userId, email: result.email, role: result.role },
          token: result.token
        });
      } else {
        // Status is false, there is an error
        res.status(400).json({
          response_code: 400,
          success: false,
          message: result.message
        });
      }
    } catch (error) {
      console.error(error);
      res.status(500).json({
        response_code: 500,
        error: error,
        success: false,
        message: 'Error occurred while registering user'
      });
    }
  },

  userLogin: async (req, res) => {
    const { email, password } = req.body;
    try {
      const result = await UserService.userLogin(email, password);
      if (result.status) {
        // Status is true, so registration is successful
        res.status(200).json({
            response_code: 200,
            success: true,
            message: result.message,
            token: result.token,
            access: result.access,
            role: result.user.role
        });
    } else {
        // Status is false, there is an error
        res.status(400).json({
            response_code: 400,
            success: false,
            message: result.message,
            access: result.access
        });
    }
    } catch (error) {
      console.error(error);
      res.status(500).json({
        response_code: 500,
        error: 'Error occurred'
      });
    }
  },

  getUserById: async (req, res) => {
    try {
      const id = Number(req.params.id);
      if (!id) return res.status(400).json({ success: false, message: 'Invalid id' });
      const result = await UserRepo.getUserById(id);
      if (!result) return res.status(404).json({ success: false, message: 'User not found' });
      return res.status(200).json({ success: true, data: result });
    } catch (err) {
      return res.status(500).json({ success: false, message: err.message });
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
      return res.status(500).json({ success: false, message: err.message });
    }
  },

  update: async (req, res) => {
    try {
      const id = Number(req.params.id);
      if (!id) return res.status(400).json({ success: false, message: 'Invalid id' });
      const payload = req.body || {};
      const result = await UserRepo.updateUser(id, payload);
      if (result.success) return res.status(200).json(result);
      if (result.message === 'User not found') return res.status(404).json(result);
      return res.status(400).json(result);
    } catch (err) {
      return res.status(500).json({ success: false, message: err.message });
    }
  },

  statusUpdate: async (req, res) => {
    try {
      const id = Number(req.params.id);
      const statusParam = req.params.params;
      if (!id || !statusParam) return res.status(400).json({ success: false, message: 'Invalid parameters' });
      const status = String(statusParam);
      const result = await UserRepo.updateUserStatus(id, status);
      if (result.success) return res.status(200).json(result);
      if (result.message === 'User not found') return res.status(404).json(result);
      return res.status(400).json(result);
    } catch (err) {
      return res.status(500).json({ success: false, message: err.message });
    }
  },

  remove: async (req, res) => {
    try {
      const id = Number(req.params.id);
      if (!id) return res.status(400).json({ success: false, message: 'Invalid id' });
      const deletedBy = req.body?.deletedBy ?? req.query?.deletedBy ?? null;
      const result = await UserRepo.deleteUser(id, deletedBy);
      if (result.success) return res.status(200).json(result);
      if (result.message === 'User not found') return res.status(404).json(result);
      return res.status(400).json(result);
    } catch (err) {
      return res.status(500).json({ success: false, message: err.message });
    }
  },

  adminDelete: async (req, res) => {
    try {
      const id = Number(req.params.id);
      if (!id) return res.status(400).json({ success: false, message: 'Invalid id' });
      const result = await UserRepo.hardDeleteUser(id);
      if (result.success) return res.status(200).json(result);
      if (result.message === 'User not found') return res.status(404).json(result);
      return res.status(400).json(result);
    } catch (err) {
      return res.status(500).json({ success: false, message: err.message });
    }
  }
};
export default UserController;