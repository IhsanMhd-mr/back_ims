import express from 'express';
import VendorController from '../controllers/vendor.controller.js';
import { authMiddleware, requireMinRole, ROLES } from '../middlewares/auth.middleware.js';

const router = express.Router();

router.use(authMiddleware);

router.get('/checkUnique/:uniqueId', VendorController.checkUnique);
router.get('/dropdown', VendorController.getAllDropdown);
router.get('/getAll', VendorController.getAll);
router.get('/get/:id', VendorController.getById);
router.post('/add', VendorController.create);
router.put('/put/:id', VendorController.update);
router.delete('/delete/:id', requireMinRole(ROLES.ADMIN), VendorController.delete);

export default router;
