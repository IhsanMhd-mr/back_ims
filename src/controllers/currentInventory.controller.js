import CurrentInventoryService from '../services/currentInventory.service.js';

const failure = (res, error) => res.status(error.status || 500).json({
  success: false,
  message: error.message || 'Unable to load current inventory',
  code: error.code,
});

const CurrentInventoryController = {
  async getAll(req, res) {
    try {
      // This endpoint is a live read model.  Mutations do not yet invalidate
      // every historical cache path, so it deliberately opts out of GET cache.
      res.locals.noCache = true;
      const data = await CurrentInventoryService.getCurrentInventory(req.query || {});
      return res.status(200).json({ success: true, data });
    } catch (error) { return failure(res, error); }
  },

  async getByProductId(req, res) {
    try {
      res.locals.noCache = true;
      const data = await CurrentInventoryService.getCurrentInventoryItem(req.params.productId);
      return res.status(200).json({ success: true, data });
    } catch (error) { return failure(res, error); }
  },

  async lookupProducts(req, res) {
    try {
      res.locals.noCache = true;
      const productIds = String(req.query.productIds || '').split(',').map(Number);
      const data = await CurrentInventoryService.getCurrentInventoryByProductIds(productIds);
      return res.status(200).json({ success: true, data: { items: data } });
    } catch (error) { return failure(res, error); }
  },

  async getSkuGroups(req, res) {
    try {
      res.locals.noCache = true;
      const data = await CurrentInventoryService.getSkuAvailabilityGroups(req.query || {});
      return res.status(200).json({ success: true, data: { items: data } });
    } catch (error) { return failure(res, error); }
  },

  async getSourceBatches(req, res) {
    try {
      res.locals.noCache = true;
      const data = await CurrentInventoryService.getSourceBatches({
        itemType: req.query.itemType,
        fkId: req.query.fkId,
      });
      return res.status(200).json({ success: true, data: { items: data } });
    } catch (error) { return failure(res, error); }
  },

  async lookupMaterials(req, res) {
    try {
      res.locals.noCache = true;
      const materialIds = String(req.query.materialIds || '').split(',').map(Number);
      const data = await CurrentInventoryService.getCurrentMaterialInventoryByIds(materialIds);
      return res.status(200).json({ success: true, data: { items: data } });
    } catch (error) { return failure(res, error); }
  },

  async getWarnings(req, res) {
    try {
      res.locals.noCache = true;
      const data = await CurrentInventoryService.getOperationalWarnings({
        role: req.user?.normalizedRole || req.user?.role || 'USER',
      });
      return res.status(200).json({ success: true, data });
    } catch (error) { return failure(res, error); }
  },

  async getMaterialSkuGroups(req, res) {
    try {
      res.locals.noCache = true;
      const data = await CurrentInventoryService.getMaterialSkuAvailabilityGroups(req.query || {});
      return res.status(200).json({ success: true, data: { items: data } });
    } catch (error) { return failure(res, error); }
  },
};

export default CurrentInventoryController;
