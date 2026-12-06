import express from 'express';
import InventoryTransactionController from '../controllers/inventory-transaction.controller.js';
import { authMiddleware, requireMinRole, ROLES } from '../middlewares/auth.middleware.js';

const router = express.Router();

router.use(authMiddleware);

router.post('/create', InventoryTransactionController.create);
router.get('/getAll', InventoryTransactionController.getAll);
router.get('/pending', InventoryTransactionController.getPending);
router.get('/type/grn', InventoryTransactionController.getGRN);
router.get('/type/customer-return', InventoryTransactionController.getCustomerReturns);
router.get('/type/vendor-return', InventoryTransactionController.getVendorReturns);
router.get('/type/wastage', InventoryTransactionController.getWastage);
router.get('/type/adjustment', InventoryTransactionController.getAdjustments);
router.get('/get/:id', InventoryTransactionController.getById);
router.get('/approval-history/:id', InventoryTransactionController.getApprovalHistory);
router.get('/view-approval-history/:id', InventoryTransactionController.viewApprovalHistory);

// Server-enforced administrative approval/rejection gates
router.patch('/approve/:id', requireMinRole(ROLES.ADMIN), InventoryTransactionController.approve);
router.patch('/reject/:id', requireMinRole(ROLES.ADMIN), InventoryTransactionController.reject);

export default router;
