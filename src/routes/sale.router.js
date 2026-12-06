import express from 'express';
import BillController from '../controllers/bill.controller.js';
import { authMiddleware, requireMinRole, ROLES } from '../middlewares/auth.middleware.js';

const router = express.Router();

router.use(authMiddleware);

router.post('/add', BillController.create);
router.get('/getAll', BillController.getAll);
router.get('/getByNumber/:bill_number', BillController.getByNumber);
router.post('/:id/approve', BillController.approve);
router.post('/:id/cancel', BillController.cancel);
router.post('/:id/reject', BillController.reject);
router.put('/put/:id', BillController.update);
router.delete('/admin_delete/:id', requireMinRole(ROLES.ADMIN), BillController.delete);

export default router;
