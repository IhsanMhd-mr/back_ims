import sequelize from '../config/db.js';
import { Product } from '../models/product.model.js';
import { Material } from '../models/mat.model.js';
import { Stock } from '../models/stock.model.js';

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

// Inventory-transaction documents may contain Products and Materials. Acquire
// real row locks in one global order (MATERIAL ids, then PRODUCT ids) before
// validating aggregate outbound requirements. Product availability honours
// active bill allocations; Materials currently have no reservation source.
export const lockAndValidateInventoryMovements = async (movements, transaction) => {
  const normalized = (movements || []).map((movement) => ({
    ...movement,
    item_type: String(movement.item_type || 'PRODUCT').toUpperCase(),
    fk_id: Number(movement.fk_id),
    qty: Number(movement.qty),
    movement_type: String(movement.movement_type || 'IN').toUpperCase(),
  }));
  const materialIds = [...new Set(normalized.filter((m) => m.item_type === 'MATERIAL').map((m) => m.fk_id).filter(Number.isInteger))].sort((a, b) => a - b);
  const productIds = [...new Set(normalized.filter((m) => m.item_type === 'PRODUCT').map((m) => m.fk_id).filter(Number.isInteger))].sort((a, b) => a - b);

  // This order is intentional. Do not replace it with parallel model queries.
  if (materialIds.length) {
    const materials = await Material.findAll({ where: { id: materialIds, status: 'ACTIVE' }, order: [['id', 'ASC']], transaction, lock: transaction.LOCK.UPDATE });
    if (materials.length !== materialIds.length) throw new ProductInventoryError('One or more materials no longer exist or are inactive', 409, 'MATERIAL_UNAVAILABLE');
  }
  if (productIds.length) await lockProductInventory(productIds, transaction);

  const [productBalances, materialOwnedRows] = await Promise.all([
    getProductInventoryBalances(productIds, transaction),
    materialIds.length ? sequelize.query(
      `SELECT fk_id, COALESCE(SUM(CASE WHEN movement_type = 'IN' THEN qty ELSE -qty END), 0) AS owned
       FROM stock_records WHERE item_type = 'MATERIAL' AND status = 'ACTIVE' AND fk_id IN (:ids) GROUP BY fk_id`,
      { replacements: { ids: materialIds }, type: sequelize.QueryTypes.SELECT, transaction },
    ) : [],
  ]);
  const balances = new Map();
  productBalances.forEach((value, id) => balances.set(`PRODUCT:${id}`, { owned: value.owned, reserved: value.reserved, available: value.available }));
  materialIds.forEach((id) => balances.set(`MATERIAL:${id}`, { owned: 0, reserved: 0, available: 0 }));
  materialOwnedRows.forEach((row) => {
    const balance = balances.get(`MATERIAL:${Number(row.fk_id)}`);
    balance.owned = Number(row.owned || 0);
    balance.available = balance.owned;
  });

  const requestedOut = new Map();
  normalized.filter((m) => m.movement_type === 'OUT').forEach((m) => {
    if (!Number.isFinite(m.qty) || m.qty <= 0) throw new ProductInventoryError('Outgoing stock quantity must be greater than zero', 400, 'INVALID_OUT_QUANTITY');
    const key = `${m.item_type}:${m.fk_id}`;
    requestedOut.set(key, (requestedOut.get(key) || 0) + m.qty);
  });
  const shortages = [];
  requestedOut.forEach((requested, key) => {
    const balance = balances.get(key);
    if (!balance || balance.available < requested) shortages.push({ inventory_key: key, requested, ...(balance || { owned: 0, reserved: 0, available: 0 }) });
  });
  if (shortages.length) throw new ProductInventoryError('Insufficient available inventory', 409, 'INSUFFICIENT_AVAILABLE_STOCK', shortages);
  return balances;
};

// Read-only balance snapshot for stock-count drafts. Approval takes the real
// locks and compares against this exact owned/reserved state before deriving a
// movement. This intentionally does not use MAX(stock_record.id): edits and
// soft-deletes can change owned stock without advancing that value.
export const getInventoryBalanceSnapshots = async (identities, transaction) => {
  const normalized = (identities || []).map((identity) => ({
    item_type: String(identity.item_type || identity.type || 'PRODUCT').toUpperCase(),
    fk_id: Number(identity.fk_id || identity.product_id || identity.material_id),
  }));
  const productIds = [...new Set(normalized.filter((item) => item.item_type === 'PRODUCT').map((item) => item.fk_id).filter(Number.isInteger))];
  const materialIds = [...new Set(normalized.filter((item) => item.item_type === 'MATERIAL').map((item) => item.fk_id).filter(Number.isInteger))];
  const [productBalances, materialRows] = await Promise.all([
    getProductInventoryBalances(productIds, transaction),
    materialIds.length ? sequelize.query(
      `SELECT fk_id, COALESCE(SUM(CASE WHEN movement_type = 'IN' THEN qty ELSE -qty END), 0) AS owned
       FROM stock_records WHERE item_type = 'MATERIAL' AND status = 'ACTIVE' AND fk_id IN (:ids) GROUP BY fk_id`,
      { replacements: { ids: materialIds }, type: sequelize.QueryTypes.SELECT, transaction },
    ) : [],
  ]);
  const snapshots = new Map();
  productBalances.forEach((balance, id) => snapshots.set(`PRODUCT:${id}`, { owned: balance.owned, reserved: balance.reserved, available: balance.available }));
  materialIds.forEach((id) => snapshots.set(`MATERIAL:${id}`, { owned: 0, reserved: 0, available: 0 }));
  materialRows.forEach((row) => {
    const balance = snapshots.get(`MATERIAL:${Number(row.fk_id)}`);
    balance.owned = Number(row.owned || 0);
    balance.available = balance.owned;
  });
  return snapshots;
};

// A selected source batch is optional for aggregate operations, but when a
// workflow supplies one (Vendor Return / Wastage), it must be a live inbound
// lot for the same exact Product/Material identity and have sufficient
// remaining quantity. This preserves the historical receipt cost and lot
// lineage instead of treating current price as history.
export const lockAndValidateSourceBatches = async (movements, transaction) => {
  const requested = new Map();
  const requestedIdentity = new Map();
  for (const movement of movements || []) {
    const batchId = Number(movement.source_batch_id);
    if (!Number.isInteger(batchId) || batchId <= 0) continue;
    const quantity = Number(movement.qty);
    if (!Number.isFinite(quantity) || quantity <= 0) {
      throw new ProductInventoryError('A selected source batch requires a positive quantity', 400, 'INVALID_BATCH_QUANTITY');
    }
    requested.set(batchId, (requested.get(batchId) || 0) + quantity);
    const identity = `${String(movement.item_type || '').toUpperCase()}:${Number(movement.fk_id)}`;
    const existingIdentity = requestedIdentity.get(batchId);
    if (existingIdentity && existingIdentity !== identity) {
      throw new ProductInventoryError('The same source batch cannot be used for different inventory identities', 400, 'INVALID_SOURCE_BATCH_IDENTITY');
    }
    requestedIdentity.set(batchId, identity);
  }
  const batchIds = [...requested.keys()].sort((a, b) => a - b);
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

  const consumedRows = await sequelize.query(
    `SELECT source_batch_id, COALESCE(SUM(qty), 0) AS consumed
     FROM stock_records
     WHERE source_batch_id IN (:batchIds) AND movement_type = 'OUT' AND status = 'ACTIVE'
     GROUP BY source_batch_id`,
    { replacements: { batchIds }, type: sequelize.QueryTypes.SELECT, transaction },
  );
  const consumedByBatch = new Map(consumedRows.map((row) => [Number(row.source_batch_id), Number(row.consumed || 0)]));
  const batchById = new Map(batches.map((batch) => [batch.id, batch]));
  const shortages = [];
  for (const [batchId, quantity] of requested) {
    const batch = batchById.get(batchId);
    const expectedIdentity = requestedIdentity.get(batchId);
    const actualIdentity = `${batch.item_type}:${batch.fk_id}`;
    if (actualIdentity !== expectedIdentity) {
      shortages.push({ source_batch_id: batchId, expected_identity: expectedIdentity, actual_identity: actualIdentity, reason: 'SOURCE_BATCH_IDENTITY_MISMATCH' });
      continue;
    }
    const remaining = Number(batch.qty || 0) - (consumedByBatch.get(batchId) || 0);
    if (remaining < quantity) shortages.push({ source_batch_id: batchId, requested: quantity, remaining, batch_number: batch.batch_number, cost: Number(batch.cost || 0) });
  }
  if (shortages.length) {
    throw new ProductInventoryError('Insufficient quantity in selected source batch', 409, 'INSUFFICIENT_SOURCE_BATCH_STOCK', shortages);
  }
  return batchById;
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
