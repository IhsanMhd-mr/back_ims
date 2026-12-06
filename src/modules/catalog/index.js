import productRouter from '../../routes/product.router.js';
import matRouter from '../../routes/mat.router.js';
import { Product } from '../../models/product.model.js';
import { Material } from '../../models/mat.model.js';
import { resolveProductMovementReferences } from '../../services/productInventory.service.js';

export const catalogModule = {
  name: 'catalog',
  foundational: true,
  dependsOn: [],

  async initialize() {
    return {
      resolveMovementReferences: (movements, transaction) =>
        resolveProductMovementReferences(movements, transaction),
      getProductById: (id, options = {}) => Product.findByPk(id, options),
      getProductsByIds: (ids, options = {}) =>
        Product.findAll({ where: { id: ids }, ...options }),
      getMaterialById: (id, options = {}) => Material.findByPk(id, options),
      getMaterialsByIds: (ids, options = {}) =>
        Material.findAll({ where: { id: ids }, ...options }),
    };
  },

  registerRoutes(app) {
    app.use('/product', productRouter);
    app.use('/material', matRouter);
  },
};

export default catalogModule;
