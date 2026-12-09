import express from 'express';
import BillController from '../controllers/bill.controller.js';
import { authMiddleware, requireMinRole, ROLES } from '../middlewares/auth.middleware.js';

const router = express.Router();

router.use(authMiddleware);

router.post('/check-availability', BillController.checkAvailability);
router.post('/add', BillController.create);
router.get('/getAll', BillController.getAll);
router.get('/getByNumber/:bill_number', BillController.getByNumber);
router.get('/get/:id', BillController.getById);
router.put('/put/:id', BillController.update);
router.post('/:id/approve', requireMinRole(ROLES.ADMIN), BillController.approve);
router.post('/:id/cancel', BillController.cancel);
router.post('/:id/reject', requireMinRole(ROLES.ADMIN), BillController.reject);
router.patch('/:id/payment-status', BillController.updatePaymentStatus);
router.patch('/status_handle/:id/:status', requireMinRole(ROLES.ADMIN), BillController.statusHandle);
router.delete('/admin_delete/:id', requireMinRole(ROLES.ADMIN), BillController.delete);

export default router;
