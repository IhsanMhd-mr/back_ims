import express from 'express';
import CurrentInventoryController from '../controllers/currentInventory.controller.js';

const router = express.Router();

router.get('/current', CurrentInventoryController.getAll);
router.get('/current/lookup', CurrentInventoryController.lookupProducts);
router.get('/current/sku-groups', CurrentInventoryController.getSkuGroups);
router.get('/current/:productId', CurrentInventoryController.getByProductId);

export default router;
