import express from 'express';
import CustomerController from '../controllers/customer.controller.js';
import { authMiddleware, requireMinRole, ROLES } from '../middlewares/auth.middleware.js';

const router = express.Router();

router.use(authMiddleware);

router.get('/checkUnique/:uniqueId', CustomerController.checkUnique);
router.get('/dropdown', CustomerController.getAllDropdown);
router.get('/getAll', CustomerController.getAll);
router.get('/get/:id', CustomerController.getById);
router.post('/add', CustomerController.create);
router.put('/put/:id', CustomerController.update);
router.delete('/delete/:id', requireMinRole(ROLES.ADMIN), CustomerController.delete);

export default router;
