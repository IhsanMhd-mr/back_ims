import express from 'express';
import CurrentInventoryController from '../controllers/currentInventory.controller.js';
import { authMiddleware } from '../middlewares/auth.middleware.js';

const router = express.Router();

router.use(authMiddleware);

router.get('/warnings', CurrentInventoryController.getWarnings);
router.get('/current', CurrentInventoryController.getAll);
router.get('/current/lookup', CurrentInventoryController.lookupProducts);
router.get('/current/sku-groups', CurrentInventoryController.getSkuGroups);
router.get('/current/source-batches', CurrentInventoryController.getSourceBatches);
router.get('/current/materials/lookup', CurrentInventoryController.lookupMaterials);
router.get('/current/materials/sku-groups', CurrentInventoryController.getMaterialSkuGroups);
router.get('/current/:productId', CurrentInventoryController.getByProductId);

export default router;
