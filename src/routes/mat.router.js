import express from 'express';
import MaterialController from '../controllers/mat.controller.js';
import { authMiddleware, requireMinRole, ROLES } from '../middlewares/auth.middleware.js';

const router = express.Router();

router.use(authMiddleware);

router.get('/getAll', MaterialController.getAll);
router.get('/list', MaterialController.getSummaries);
router.get('/grouped_list', MaterialController.listSkus);
router.get('/sku/:sku', MaterialController.getSkuVariants);
router.get('/search', MaterialController.search);
router.get('/variant/:variant_id', MaterialController.getByVariantId);
router.get('/get/:id', MaterialController.getById);

router.post('/add', requireMinRole(ROLES.ADMIN), MaterialController.create);
router.post('/clone', requireMinRole(ROLES.ADMIN), MaterialController.cloneWithPrice);
router.put('/put/:id', requireMinRole(ROLES.ADMIN), MaterialController.update);
router.patch('/status/:id/:params', requireMinRole(ROLES.ADMIN), MaterialController.statusUpdate);
router.patch('/remove/:id', requireMinRole(ROLES.ADMIN), MaterialController.remove);
router.delete('/admin_delete/:id', requireMinRole(ROLES.ADMIN), MaterialController.adminDelete);

export default router;
