import { Product } from '../models/product.model.js';
import { Material } from '../models/mat.model.js';
import { Stock } from '../models/stock.model.js';
import InventoryCoreService from '../modules/inventory-core/inventoryCore.service.js';

export class ProductInventoryError extends Error {
  constructor(message, status = 409, code = 'PRODUCT_INVENTORY_ERROR', details = undefined) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export const lockProductInventory = async (productIds, transaction) => {
  const ids = [...new Set((productIds || []).map(Number).filter((n) => Number.isInteger(n) && n > 0))].sort((a, b) => a - b);
  if (!ids.length) return [];
  const { products } = await InventoryCoreService.lockCatalogIdentities(
    ids.map((id) => ({ item_type: 'PRODUCT', fk_id: id })),
    transaction,
  ).catch((err) => {
    throw new ProductInventoryError(err.message, err.status || 409, err.code || 'PRODUCT_UNAVAILABLE');
  });
  return products;
};

export const getProductInventoryBalances = async (productIds, transaction) => {
  const ids = [...new Set((productIds || []).map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  const coreBalances = await InventoryCoreService.getBalances(
    ids.map((id) => ({ item_type: 'PRODUCT', fk_id: id })),
    transaction,
  );
  const result = new Map();
  ids.forEach((id) => {
    const b = coreBalances.get(`PRODUCT:${id}`) || { owned: 0, reserved: 0, available: 0 };
    result.set(id, { product_id: id, owned: b.owned, reserved: b.reserved, available: b.available });
  });
  return result;
};

/**
 * Locks product rows in deterministic order and validates positive movement
 * quantities. Negative aggregate balances are allowed by business rule and
 * never block outbound movements.
 */
export const lockAndValidateProductMovements = async (movements, transaction) => {
  const productMovements = (movements || []).filter(
    (movement) => String(movement.item_type || '').toUpperCase() === 'PRODUCT',
  );
  const productIds = productMovements.map((movement) => Number(movement.fk_id));
  await lockProductInventory(productIds, transaction);

  productMovements
    .filter((movement) => String(movement.movement_type || 'IN').toUpperCase() === 'OUT')
    .forEach((movement) => {
      const quantity = Number(movement.qty || 0);
      if (!Number.isFinite(quantity) || quantity <= 0) {
        throw new ProductInventoryError('Outgoing stock quantity must be greater than zero', 400, 'INVALID_OUT_QUANTITY');
      }
    });

  return getProductInventoryBalances(productIds, transaction);
};

/**
 * Acquires deterministic row locks (MATERIAL IDs ASC, then PRODUCT IDs ASC)
 * and validates positive outbound quantities without blocking negative
 * aggregate stock balances.
 */
export const lockAndValidateInventoryMovements = async (movements, transaction) => {
  const normalized = (movements || []).map((movement) => ({
    ...movement,
    item_type: String(movement.item_type || 'PRODUCT').toUpperCase(),
    fk_id: Number(movement.fk_id),
    qty: Number(movement.qty),
    movement_type: String(movement.movement_type || 'IN').toUpperCase(),
  }));

  normalized
    .filter((m) => m.movement_type === 'OUT')
    .forEach((m) => {
      if (!Number.isFinite(m.qty) || m.qty <= 0) {
        throw new ProductInventoryError('Outgoing stock quantity must be greater than zero', 400, 'INVALID_OUT_QUANTITY');
      }
    });

  await InventoryCoreService.lockCatalogIdentities(normalized, transaction).catch((err) => {
    throw new ProductInventoryError(err.message, err.status || 409, err.code || 'ITEM_UNAVAILABLE');
  });

  return InventoryCoreService.getBalances(normalized, transaction);
};

export const getInventoryBalanceSnapshots = async (identities, transaction) => {
  return InventoryCoreService.getBalances(identities, transaction);
};

/**
 * Validates that any explicitly referenced source_batch_id exists, is an active
 * IN batch, and matches the exact (item_type, fk_id) identity. If outbound qty
 * exceeds that batch's remaining quantity, allocation caps batch consumption at
 * remainingQuantity (>= 0) and distributes excess to FIFO / UNMATCHED rather
 * than making the receipt batch negative or blocking the operation.
 */
export const lockAndValidateSourceBatches = async (movements, transaction) => {
  const requestedIdentity = new Map();
  for (const movement of movements || []) {
    const batchId = Number(movement.source_batch_id);
    if (!Number.isInteger(batchId) || batchId <= 0) continue;
    const quantity = Number(movement.qty);
    if (!Number.isFinite(quantity) || quantity <= 0) {
      throw new ProductInventoryError('A selected source batch requires a positive quantity', 400, 'INVALID_BATCH_QUANTITY');
    }
    const identity = `${String(movement.item_type || '').toUpperCase()}:${Number(movement.fk_id)}`;
    const existingIdentity = requestedIdentity.get(batchId);
    if (existingIdentity && existingIdentity !== identity) {
      throw new ProductInventoryError('The same source batch cannot be used for different inventory identities', 400, 'INVALID_SOURCE_BATCH_IDENTITY');
    }
    requestedIdentity.set(batchId, identity);
  }

  const batchIds = [...requestedIdentity.keys()].sort((a, b) => a - b);
  if (!batchIds.length) return new Map();

  const batches = await Stock.findAll({
    where: { id: batchIds, movement_type: 'IN', status: 'ACTIVE' },
    order: [['id', 'ASC']],
    transaction,
    lock: transaction.LOCK.UPDATE,
  });
  if (batches.length !== batchIds.length) {
    throw new ProductInventoryError('One or more selected source batches are unavailable', 409, 'SOURCE_BATCH_UNAVAILABLE');
  }

  const batchById = new Map(batches.map((batch) => [batch.id, batch]));
  const mismatches = [];
  for (const [batchId, expectedIdentity] of requestedIdentity) {
    const batch = batchById.get(batchId);
    const actualIdentity = `${batch.item_type}:${batch.fk_id}`;
    if (actualIdentity !== expectedIdentity) {
      mismatches.push({
        source_batch_id: batchId,
        expected_identity: expectedIdentity,
        actual_identity: actualIdentity,
        reason: 'SOURCE_BATCH_IDENTITY_MISMATCH',
      });
    }
  }
  if (mismatches.length) {
    throw new ProductInventoryError('Selected source batch does not match item identity', 400, 'SOURCE_BATCH_IDENTITY_MISMATCH', mismatches);
  }
  return batchById;
};

export const resolveProductMovementReferences = async (movements, transaction) => {
  const unresolvedProductVariants = [...new Set(movements
    .filter((movement) => String(movement.item_type || '').toUpperCase() === 'PRODUCT' && !Number(movement.fk_id))
    .map((movement) => String(movement.variant_id || '').trim())
    .filter(Boolean))];
  const unresolvedMaterials = movements.filter(
    (movement) => String(movement.item_type || '').toUpperCase() === 'MATERIAL' && !Number(movement.fk_id),
  );

  const productsByVariant = new Map();
  if (unresolvedProductVariants.length) {
    const products = await Product.findAll({ where: { variant_id: unresolvedProductVariants }, transaction });
    products.forEach((product) => productsByVariant.set(product.variant_id, product));
  }

  const materialsByVariant = new Map();
  const materialsBySku = new Map();
  if (unresolvedMaterials.length) {
    const matVariants = [...new Set(unresolvedMaterials.map((m) => String(m.variant_id || '').trim()).filter(Boolean))];
    const matSkus = [...new Set(unresolvedMaterials.filter((m) => !String(m.variant_id || '').trim()).map((m) => String(m.sku || '').trim()).filter(Boolean))];
    if (matVariants.length) {
      const mats = await Material.findAll({ where: { variant_id: matVariants }, transaction });
      mats.forEach((mat) => materialsByVariant.set(mat.variant_id, mat));
    }
    if (matSkus.length) {
      const mats = await Material.findAll({ where: { sku: matSkus, status: 'ACTIVE' }, transaction });
      mats.forEach((mat) => {
        const list = materialsBySku.get(mat.sku) || [];
        list.push(mat);
        materialsBySku.set(mat.sku, list);
      });
    }
  }

  return movements.map((movement) => {
    const type = String(movement.item_type || '').toUpperCase();
    if (Number(movement.fk_id)) return movement;
    if (type === 'PRODUCT') {
      const product = productsByVariant.get(String(movement.variant_id || '').trim());
      if (!product) throw new ProductInventoryError('Product movement requires fk_id or a valid variant_id', 400, 'PRODUCT_REFERENCE_REQUIRED');
      return { ...movement, fk_id: product.id, sku: movement.sku || product.sku, variant_id: product.variant_id, item_name: movement.item_name || product.name, unit: movement.unit || product.unit };
    }
    if (type === 'MATERIAL') {
      const variantKey = String(movement.variant_id || '').trim();
      let material = variantKey ? materialsByVariant.get(variantKey) : null;
      if (!material && !variantKey) {
        const skuMatches = materialsBySku.get(String(movement.sku || '').trim()) || [];
        if (skuMatches.length === 1) material = skuMatches[0];
      }
      if (!material) throw new ProductInventoryError('Material movement requires fk_id or a valid unambiguous variant_id/sku', 400, 'MATERIAL_REFERENCE_REQUIRED');
      return { ...movement, fk_id: material.id, sku: movement.sku || material.sku, variant_id: material.variant_id, item_name: movement.item_name || material.name, unit: movement.unit || material.unit };
    }
    return movement;
  });
};
