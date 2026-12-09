import express from 'express';
import SalesRefundController from '../controllers/sales-refund.controller.js';
import { authMiddleware, requireMinRole, ROLES } from '../middlewares/auth.middleware.js';

const router = express.Router();
router.use(authMiddleware);

router.get('/eligible-bills', SalesRefundController.eligibleBills);
router.get('/bill/:billId/summary', SalesRefundController.billSummary);
router.get('/', SalesRefundController.list);
router.get('/:id', SalesRefundController.getById);
router.post('/', SalesRefundController.create);
router.post('/quick', SalesRefundController.createQuick);
router.post('/:id/approve', requireMinRole(ROLES.ADMIN), SalesRefundController.approve);
router.post('/:id/reject', requireMinRole(ROLES.ADMIN), SalesRefundController.reject);
router.post('/:id/settle', requireMinRole(ROLES.ADMIN), SalesRefundController.settle);
router.post('/:id/receive-goods', requireMinRole(ROLES.ADMIN), SalesRefundController.receiveGoods);
router.post('/:id/inspect', requireMinRole(ROLES.ADMIN), SalesRefundController.inspect);

export default router;
