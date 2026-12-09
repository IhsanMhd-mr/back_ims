import express from 'express';
import ProductController from '../controllers/product.controller.js';
import { authMiddleware, requireMinRole, ROLES } from '../middlewares/auth.middleware.js';

const router = express.Router();

router.use(authMiddleware);

router.get('/getAll', ProductController.getAll);
router.get('/list', ProductController.getSummaries);
router.get('/grouped_list', ProductController.listSkus);
router.get('/sku/:sku', ProductController.getSkuVariants);
router.get('/search', ProductController.search);
router.get('/variant/:variant_id', ProductController.getByVariantId);
router.get('/get/:id', ProductController.getById);

router.post('/add', requireMinRole(ROLES.ADMIN), ProductController.create);
router.post('/clone', requireMinRole(ROLES.ADMIN), ProductController.cloneWithPrice);
router.put('/put/:id', requireMinRole(ROLES.ADMIN), ProductController.update);
router.patch('/status/:id/:params', requireMinRole(ROLES.ADMIN), ProductController.statusUpdate);
router.patch('/remove/:id', requireMinRole(ROLES.ADMIN), ProductController.remove);
router.delete('/admin_delete/:id', requireMinRole(ROLES.ADMIN), ProductController.adminDelete);

export default router;
