import sequelize from '../config/db.js';
import { Product } from '../models/product.model.js';

export class ProductInventoryError extends Error {
  constructor(message, status = 409, code = 'PRODUCT_INVENTORY_ERROR', details = undefined) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export const lockProductInventory = async (productIds, transaction) => {
  const ids = [...new Set(productIds.map(Number).filter(Number.isInteger))].sort((a, b) => a - b);
  if (!ids.length) return [];
  const products = await Product.findAll({
    where: { id: ids, status: 'ACTIVE' }, order: [['id', 'ASC']], transaction, lock: transaction.LOCK.UPDATE,
  });
  if (products.length !== ids.length) throw new ProductInventoryError('One or more products no longer exist or are inactive', 409, 'PRODUCT_UNAVAILABLE');
  return products;
};

export const getProductInventoryBalances = async (productIds, transaction) => {
  const ids = [...new Set(productIds.map(Number).filter(Number.isInteger))];
  const balances = new Map(ids.map((id) => [id, { product_id: id, owned: 0, reserved: 0, available: 0 }]));
  if (!ids.length) return balances;
  const [ownedRows, reservedRows] = await Promise.all([
    sequelize.query(`SELECT fk_id, COALESCE(SUM(CASE WHEN movement_type = 'IN' THEN qty ELSE -qty END), 0) AS owned FROM stock_records WHERE item_type = 'PRODUCT' AND status = 'ACTIVE' AND fk_id IN (:ids) GROUP BY fk_id`, { replacements: { ids }, type: sequelize.QueryTypes.SELECT, transaction }),
    sequelize.query(`SELECT fk_id, COALESCE(SUM(quantity), 0) AS reserved FROM bill_allocations WHERE item_type = 'PRODUCT' AND status = 'ACTIVE' AND fk_id IN (:ids) GROUP BY fk_id`, { replacements: { ids }, type: sequelize.QueryTypes.SELECT, transaction }),
  ]);
  ownedRows.forEach((row) => { balances.get(Number(row.fk_id)).owned = Number(row.owned || 0); });
  reservedRows.forEach((row) => { balances.get(Number(row.fk_id)).reserved = Number(row.reserved || 0); });
  for (const value of balances.values()) {
    value.available = value.owned - value.reserved;
    if (value.owned < 0 || value.reserved < 0 || value.reserved > value.owned) {
      throw new ProductInventoryError(`Inventory integrity violation for PRODUCT:${value.product_id}`, 409, 'INVENTORY_INTEGRITY_VIOLATION', value);
    }
  }
  return balances;
};

export const lockAndValidateProductMovements = async (movements, transaction) => {
  const productMovements = movements.filter((movement) => String(movement.item_type || '').toUpperCase() === 'PRODUCT');
  const productIds = productMovements.map((movement) => Number(movement.fk_id));
  await lockProductInventory(productIds, transaction);
  const balances = await getProductInventoryBalances(productIds, transaction);
  const requestedOut = new Map();
  productMovements.filter((movement) => String(movement.movement_type || 'IN').toUpperCase() === 'OUT').forEach((movement) => {
    const quantity = Number(movement.qty || 0);
    if (!Number.isFinite(quantity) || quantity <= 0) throw new ProductInventoryError('Outgoing stock quantity must be greater than zero', 400, 'INVALID_OUT_QUANTITY');
    const productId = Number(movement.fk_id);
    requestedOut.set(productId, (requestedOut.get(productId) || 0) + quantity);
  });
  const shortages = [];
  for (const [productId, requested] of requestedOut) {
    const balance = balances.get(productId);
    if (!balance || balance.available < requested) shortages.push({ product_id: productId, requested, ...(balance || { owned: 0, reserved: 0, available: 0 }) });
  }
  if (shortages.length) throw new ProductInventoryError('Insufficient unallocated product stock', 409, 'INSUFFICIENT_AVAILABLE_STOCK', shortages);
  return balances;
};

// Conversion/production lines normally carry fk_id already. When a product
// line arrives with only a variant ID, resolve it before obtaining the stable
// Product-row lock; SKU alone is intentionally not accepted because it can
// identify several variants.
export const resolveProductMovementReferences = async (movements, transaction) => {
  const unresolvedVariants = [...new Set(movements
    .filter((movement) => String(movement.item_type || '').toUpperCase() === 'PRODUCT' && !Number(movement.fk_id))
    .map((movement) => String(movement.variant_id || '').trim())
    .filter(Boolean))];
  if (!unresolvedVariants.length) return movements;
  const products = await Product.findAll({ where: { variant_id: unresolvedVariants }, transaction });
  const byVariant = new Map(products.map((product) => [product.variant_id, product]));
  return movements.map((movement) => {
    if (String(movement.item_type || '').toUpperCase() !== 'PRODUCT' || Number(movement.fk_id)) return movement;
    const product = byVariant.get(String(movement.variant_id || '').trim());
    if (!product) throw new ProductInventoryError('Product movement requires fk_id or a valid variant_id', 400, 'PRODUCT_REFERENCE_REQUIRED');
    return { ...movement, fk_id: product.id, sku: movement.sku || product.sku, variant_id: product.variant_id, item_name: movement.item_name || product.name };
  });
};
