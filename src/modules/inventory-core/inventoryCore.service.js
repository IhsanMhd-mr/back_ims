import sequelize from '../../config/db.js';
import { Stock, refreshCurrentValueBulk } from '../../models/stock.model.js';
import { StockBatchAllocation } from '../../models/stock-batch-allocation.model.js';
import { Product } from '../../models/product.model.js';
import { Material } from '../../models/mat.model.js';
import { roundQty, subQty, addQty, roundUnitCost } from '../../core/precision.js';

export class InventoryCoreError extends Error {
  constructor(message, status = 400, code = 'INVENTORY_CORE_ERROR', details = undefined) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

/**
 * Reservation providers registered by optional reservation-owning modules
 * (e.g. sales-billing registers its active bill_allocations lookup).
 * If no reservation module is enabled, reserved quantities default to 0.
 */
const reservationProviders = [];

export function registerReservationProvider(providerFn) {
  if (typeof providerFn === 'function' && !reservationProviders.includes(providerFn)) {
    reservationProviders.push(providerFn);
  }
}

export function clearReservationProviders() {
  reservationProviders.length = 0;
}

/**
 * SQL fragment computing total consumed quantity per source_batch_id across:
 * 1. Explicit/FIFO allocations in stock_batch_allocations (status = 'ACTIVE')
 * 2. Legacy OUT rows in stock_records with source_batch_id set before
 *    stock_batch_allocations existed (avoiding double counting).
 */
export const CONSUMED_BY_BATCH_CTE = `
  SELECT source_batch_id, SUM(consumed_qty) AS total_out
  FROM (
    SELECT sba.source_batch_id, SUM(sba.allocated_qty) AS consumed_qty
    FROM stock_batch_allocations sba
    JOIN stock_records out_sr ON out_sr.id = sba.outbound_stock_record_id
    WHERE sba.status = 'ACTIVE'
      AND sba.source_batch_id IS NOT NULL
      AND out_sr.status = 'ACTIVE'
      AND out_sr."deletedAt" IS NULL
    GROUP BY sba.source_batch_id

    UNION ALL

    SELECT sr.source_batch_id, SUM(sr.qty) AS consumed_qty
    FROM stock_records sr
    WHERE sr.movement_type = 'OUT'
      AND sr.status = 'ACTIVE'
      AND sr."deletedAt" IS NULL
      AND sr.source_batch_id IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM stock_batch_allocations sba2
        WHERE sba2.outbound_stock_record_id = sr.id
      )
    GROUP BY sr.source_batch_id
  ) combined_consumed
  GROUP BY source_batch_id
`;

async function getReservedByProductIds(productIds, transaction) {
  const map = new Map(productIds.map((id) => [Number(id), 0]));
  if (!productIds.length) return map;

  if (reservationProviders.length > 0) {
    for (const provider of reservationProviders) {
      const providerMap = await provider(productIds, { transaction });
      for (const [id, qty] of providerMap.entries()) {
        map.set(Number(id), addQty(map.get(Number(id)) || 0, qty));
      }
    }
    return map;
  }

  // Fallback if called directly in standalone scripts before module boot
  const [reg] = await sequelize.query(
    `SELECT to_regclass('public.bill_allocations') AS reg`,
    { type: sequelize.QueryTypes.SELECT, transaction },
  );
  if (reg?.reg) {
    const rows = await sequelize.query(
      `SELECT fk_id, COALESCE(SUM(quantity), 0) AS reserved
       FROM bill_allocations
       WHERE item_type = 'PRODUCT' AND status = 'ACTIVE' AND fk_id IN (:ids)
       GROUP BY fk_id`,
      { replacements: { ids: productIds }, type: sequelize.QueryTypes.SELECT, transaction },
    );
    rows.forEach((r) => map.set(Number(r.fk_id), roundQty(r.reserved)));
  }
  return map;
}

export const InventoryCoreService = {
  registerReservationProvider,
  clearReservationProviders,

  /**
   * Deterministic row-level mutex: always locks MATERIAL IDs ASC, then PRODUCT IDs ASC.
   */
  async lockCatalogIdentities(identities, transaction) {
    const normalized = (identities || []).map((it) => ({
      item_type: String(it.item_type || it.type || 'PRODUCT').toUpperCase(),
      fk_id: Number(it.fk_id || it.product_id || it.material_id),
    }));

    const materialIds = [
      ...new Set(
        normalized
          .filter((m) => m.item_type === 'MATERIAL' && Number.isInteger(m.fk_id) && m.fk_id > 0)
          .map((m) => m.fk_id),
      ),
    ].sort((a, b) => a - b);

    const productIds = [
      ...new Set(
        normalized
          .filter((m) => m.item_type === 'PRODUCT' && Number.isInteger(m.fk_id) && m.fk_id > 0)
          .map((m) => m.fk_id),
      ),
    ].sort((a, b) => a - b);

    let materials = [];
    let products = [];

    if (materialIds.length) {
      materials = await Material.findAll({
        where: { id: materialIds, status: 'ACTIVE' },
        order: [['id', 'ASC']],
        transaction,
        lock: transaction.LOCK.UPDATE,
      });
      if (materials.length !== materialIds.length) {
        throw new InventoryCoreError(
          'One or more materials no longer exist or are inactive',
          409,
          'MATERIAL_UNAVAILABLE',
        );
      }
    }

    if (productIds.length) {
      products = await Product.findAll({
        where: { id: productIds, status: 'ACTIVE' },
        order: [['id', 'ASC']],
        transaction,
        lock: transaction.LOCK.UPDATE,
      });
      if (products.length !== productIds.length) {
        throw new InventoryCoreError(
          'One or more products no longer exist or are inactive',
          409,
          'PRODUCT_UNAVAILABLE',
        );
      }
    }

    return { materials, products, materialIds, productIds };
  },

  /**
   * Computes exact signed balances (owned, reserved, available).
   * Negative owned and negative available balances are preserved without clamping.
   */
  async getBalances(identities, transaction) {
    const normalized = (identities || []).map((it) => ({
      item_type: String(it.item_type || it.type || 'PRODUCT').toUpperCase(),
      fk_id: Number(it.fk_id || it.product_id || it.material_id),
    }));

    const productIds = [
      ...new Set(
        normalized
          .filter((m) => m.item_type === 'PRODUCT' && Number.isInteger(m.fk_id) && m.fk_id > 0)
          .map((m) => m.fk_id),
      ),
    ];
    const materialIds = [
      ...new Set(
        normalized
          .filter((m) => m.item_type === 'MATERIAL' && Number.isInteger(m.fk_id) && m.fk_id > 0)
          .map((m) => m.fk_id),
      ),
    ];

    const [prodOwnedRows, prodReservedMap, matOwnedRows] = await Promise.all([
      productIds.length
        ? sequelize.query(
            `SELECT fk_id, COALESCE(SUM(CASE WHEN movement_type = 'IN' THEN qty ELSE -qty END), 0) AS owned
             FROM stock_records
             WHERE item_type = 'PRODUCT' AND status = 'ACTIVE' AND "deletedAt" IS NULL AND fk_id IN (:ids)
             GROUP BY fk_id`,
            { replacements: { ids: productIds }, type: sequelize.QueryTypes.SELECT, transaction },
          )
        : [],
      getReservedByProductIds(productIds, transaction),
      materialIds.length
        ? sequelize.query(
            `SELECT fk_id, COALESCE(SUM(CASE WHEN movement_type = 'IN' THEN qty ELSE -qty END), 0) AS owned
             FROM stock_records
             WHERE item_type = 'MATERIAL' AND status = 'ACTIVE' AND "deletedAt" IS NULL AND fk_id IN (:ids)
             GROUP BY fk_id`,
            { replacements: { ids: materialIds }, type: sequelize.QueryTypes.SELECT, transaction },
          )
        : [],
    ]);

    const balances = new Map();
    productIds.forEach((id) => {
      const reserved = roundQty(prodReservedMap.get(id) || 0);
      balances.set(`PRODUCT:${id}`, {
        item_type: 'PRODUCT',
        fk_id: id,
        owned: 0,
        reserved,
        available: subQty(0, reserved),
      });
    });
    prodOwnedRows.forEach((r) => {
      const id = Number(r.fk_id);
      const entry = balances.get(`PRODUCT:${id}`);
      if (entry) {
        entry.owned = roundQty(r.owned);
        entry.available = subQty(entry.owned, entry.reserved);
      }
    });

    materialIds.forEach((id) => {
      balances.set(`MATERIAL:${id}`, {
        item_type: 'MATERIAL',
        fk_id: id,
        owned: 0,
        reserved: 0,
        available: 0,
      });
    });
    matOwnedRows.forEach((r) => {
      const id = Number(r.fk_id);
      const entry = balances.get(`MATERIAL:${id}`);
      if (entry) {
        entry.owned = roundQty(r.owned);
        entry.available = entry.owned;
      }
    });

    return balances;
  },

  /**
   * Lists positive remaining IN receipt batches for an exact (item_type, fk_id).
   * Individual receipt batches never return negative remaining quantities.
   */
  async getAvailableBatches({ itemType, fkId, transaction, lock = false }) {
    const normalizedType = String(itemType || '').toUpperCase();
    const id = Number(fkId);
    if (!['PRODUCT', 'MATERIAL'].includes(normalizedType) || !Number.isInteger(id) || id <= 0) {
      throw new InventoryCoreError(
        'A valid PRODUCT or MATERIAL identity is required',
        400,
        'INVALID_INVENTORY_IDENTITY',
      );
    }

    if (lock && transaction) {
      // Lock candidate IN rows first so concurrent FIFO consumers serialize cleanly
      await Stock.findAll({
        where: { item_type: normalizedType, fk_id: id, movement_type: 'IN', status: 'ACTIVE' },
        attributes: ['id'],
        order: [['date', 'ASC'], ['id', 'ASC']],
        transaction,
        lock: transaction.LOCK.UPDATE,
      });
    }

    const rows = await sequelize.query(
      `
      SELECT
        s.id AS "sourceBatchId",
        s.fk_id AS "fkId",
        s.item_type AS "itemType",
        s.batch_number AS "batchNumber",
        s.date AS "receivedDate",
        s.cost,
        s.qty AS "receivedQuantity",
        GREATEST(0, s.qty - COALESCE(consumed.total_out, 0)) AS "remainingQuantity",
        s.unit,
        s.sku,
        s.variant_id AS "variantId",
        s.item_name AS "itemName"
      FROM stock_records s
      LEFT JOIN (${CONSUMED_BY_BATCH_CTE}) consumed ON consumed.source_batch_id = s.id
      WHERE s.item_type = :itemType
        AND s.fk_id = :fkId
        AND s.movement_type = 'IN'
        AND s.status = 'ACTIVE'
        AND s."deletedAt" IS NULL
        AND (s.qty - COALESCE(consumed.total_out, 0)) > 0
      ORDER BY s.date ASC NULLS LAST, s.id ASC
      `,
      {
        replacements: { itemType: normalizedType, fkId: id },
        type: sequelize.QueryTypes.SELECT,
        transaction,
      },
    );

    return rows.map((row) => ({
      sourceBatchId: Number(row.sourceBatchId),
      fkId: Number(row.fkId),
      itemType: row.itemType,
      batchNumber: row.batchNumber,
      receivedDate: row.receivedDate,
      cost: roundUnitCost(row.cost),
      receivedQuantity: roundQty(row.receivedQuantity),
      remainingQuantity: roundQty(row.remainingQuantity),
      unit: row.unit,
      sku: row.sku,
      variantId: row.variantId,
      itemName: row.itemName,
    }));
  },

  /**
   * Allocates an already-created outbound Stock record across receipt batches
   * (supporting optional preferred/explicit source_batch_id first, then FIFO,
   * then explicit UNMATCHED row if outbound qty exceeds available batches).
   *
   * Used by Sales approval and Inventory Transaction approval where 1 ledger
   * row per sale/transaction line is enforced by partial unique indexes.
   */
  async allocateOutboundStockRecord(outboundStockRecord, { preferredBatchId = null, fallbackCost = 0, transaction }) {
    const itemType = String(outboundStockRecord.item_type).toUpperCase();
    const fkId = Number(outboundStockRecord.fk_id);
    let remainingNeeded = roundQty(outboundStockRecord.qty);
    if (remainingNeeded <= 0) return { allocations: [], totalCost: 0, unmatchedQty: 0 };

    // If caller specified a preferred/explicit source batch, validate its identity!
    let explicitBatchId = Number(preferredBatchId || outboundStockRecord.source_batch_id) || null;
    if (explicitBatchId) {
      const targetBatch = await Stock.findOne({
        where: { id: explicitBatchId, movement_type: 'IN', status: 'ACTIVE' },
        transaction,
        lock: transaction.LOCK.UPDATE,
      });
      if (!targetBatch) {
        throw new InventoryCoreError(
          `Selected source batch #${explicitBatchId} does not exist or is inactive`,
          404,
          'SOURCE_BATCH_UNAVAILABLE',
        );
      }
      if (String(targetBatch.item_type).toUpperCase() !== itemType || Number(targetBatch.fk_id) !== fkId) {
        throw new InventoryCoreError(
          `Selected source batch #${explicitBatchId} belongs to ${targetBatch.item_type}:${targetBatch.fk_id}, not ${itemType}:${fkId}`,
          400,
          'SOURCE_BATCH_IDENTITY_MISMATCH',
        );
      }
    }

    const availableBatches = await InventoryCoreService.getAvailableBatches({
      itemType,
      fkId,
      transaction,
      lock: true,
    });

    // Order explicitBatchId first if it still has remaining quantity, then FIFO order
    const orderedBatches = explicitBatchId
      ? [
          ...availableBatches.filter((b) => b.sourceBatchId === explicitBatchId),
          ...availableBatches.filter((b) => b.sourceBatchId !== explicitBatchId),
        ]
      : availableBatches;

    const allocationPayloads = [];
    let weightedCostSum = 0;
    let matchedQtySum = 0;

    for (const batch of orderedBatches) {
      if (remainingNeeded <= 0) break;
      if (batch.remainingQuantity <= 0) continue;

      const allocQty = Math.min(batch.remainingQuantity, remainingNeeded);
      if (allocQty <= 0) continue;

      const allocType = explicitBatchId && batch.sourceBatchId === explicitBatchId
        ? 'EXPLICIT_BATCH'
        : 'FIFO_BATCH';

      allocationPayloads.push({
        outbound_stock_record_id: outboundStockRecord.id,
        source_batch_id: batch.sourceBatchId,
        item_type: itemType,
        fk_id: fkId,
        allocated_qty: allocQty,
        unit_cost: batch.cost,
        allocation_type: allocType,
        status: 'ACTIVE',
      });

      weightedCostSum += allocQty * batch.cost;
      matchedQtySum = addQty(matchedQtySum, allocQty);
      remainingNeeded = subQty(remainingNeeded, allocQty);
    }

    const unmatchedQty = remainingNeeded > 0 ? remainingNeeded : 0;
    const resolvedFallbackCost = roundUnitCost(fallbackCost || outboundStockRecord.cost || 0);

    if (unmatchedQty > 0) {
      allocationPayloads.push({
        outbound_stock_record_id: outboundStockRecord.id,
        source_batch_id: null,
        item_type: itemType,
        fk_id: fkId,
        allocated_qty: unmatchedQty,
        unit_cost: resolvedFallbackCost,
        allocation_type: 'UNMATCHED',
        status: 'ACTIVE',
      });
      weightedCostSum += unmatchedQty * resolvedFallbackCost;
    }

    const createdAllocations = allocationPayloads.length
      ? await StockBatchAllocation.bulkCreate(allocationPayloads, { transaction, returning: true })
      : [];

    // Update source_batch_id on the outbound row if 100% fulfilled by a single batch,
    // or clear it if split/unmatched so batch-level remaining math never over-deducts.
    const singleMatchedBatchId =
      allocationPayloads.length === 1 && allocationPayloads[0].source_batch_id
        ? allocationPayloads[0].source_batch_id
        : null;

    const totalQty = roundQty(outboundStockRecord.qty);
    const effectiveUnitCost =
      totalQty > 0 ? roundUnitCost(weightedCostSum / totalQty) : resolvedFallbackCost;

    const updates = {};
    if (outboundStockRecord.source_batch_id !== singleMatchedBatchId) {
      updates.source_batch_id = singleMatchedBatchId;
    }
    if (matchedQtySum > 0 && Number(outboundStockRecord.cost || 0) === 0 && effectiveUnitCost > 0) {
      updates.cost = effectiveUnitCost;
    }
    if (Object.keys(updates).length > 0) {
      await outboundStockRecord.update(updates, { transaction });
    }

    return {
      allocations: createdAllocations,
      matchedQty: matchedQtySum,
      unmatchedQty,
      totalCost: roundUnitCost(weightedCostSum),
    };
  },

  /**
   * Public SKU/Variant availability check for external modules (e.g. Stock Conversion).
   * Never clamps negative stock to zero.
   */
  async getSkuOrVariantAvailability({ sku, itemType = null, fkId = null, variantId = null, transaction }) {
    const normalizedType = itemType ? String(itemType).toUpperCase() : null;
    const numericFkId = Number(fkId) > 0 ? Number(fkId) : null;
    const cleanVariant = variantId ? String(variantId).trim() : null;

    // Resolve catalog item first so items with 0 stock records still return accurate unit/identity
    let catalogUnit = null;
    let resolvedType = normalizedType;
    let resolvedFkIds = numericFkId ? [numericFkId] : [];

    if (!resolvedType || resolvedType === 'MATERIAL') {
      const matWhere = {
        status: 'ACTIVE',
        ...(numericFkId ? { id: numericFkId } : cleanVariant ? { variant_id: cleanVariant } : sku ? { sku } : {}),
      };
      const mats = await Material.findAll({ where: matWhere, attributes: ['id', 'unit', 'sku'], transaction });
      if (mats.length) {
        resolvedType = 'MATERIAL';
        catalogUnit = mats[0].unit;
        if (!numericFkId) resolvedFkIds = mats.map((m) => m.id);
      }
    }

    if ((!resolvedType || resolvedType === 'PRODUCT') && resolvedFkIds.length === 0) {
      const prodWhere = {
        status: 'ACTIVE',
        ...(numericFkId ? { id: numericFkId } : cleanVariant ? { variant_id: cleanVariant } : sku ? { sku } : {}),
      };
      const prods = await Product.findAll({ where: prodWhere, attributes: ['id', 'unit', 'sku'], transaction });
      if (prods.length) {
        resolvedType = 'PRODUCT';
        catalogUnit = prods[0].unit;
        if (!numericFkId) resolvedFkIds = prods.map((p) => p.id);
      }
    }

    const summaryRows = await sequelize.query(
      `
      SELECT
        s.item_type,
        s.fk_id,
        MAX(s.unit) AS unit,
        COALESCE(SUM(CASE WHEN s.movement_type = 'IN' THEN s.qty ELSE -s.qty END), 0) AS owned_qty
      FROM stock_records s
      WHERE s.status = 'ACTIVE' AND s."deletedAt" IS NULL
        AND (:sku IS NULL OR s.sku = :sku)
        AND (:itemType IS NULL OR s.item_type = :itemType)
        AND (:fkId IS NULL OR s.fk_id = :fkId)
        AND (:variantId IS NULL OR s.variant_id = :variantId)
      GROUP BY s.item_type, s.fk_id
      `,
      {
        replacements: {
          sku: sku || null,
          itemType: resolvedType,
          fkId: numericFkId,
          variantId: cleanVariant,
        },
        type: sequelize.QueryTypes.SELECT,
        transaction,
      },
    );

    const ownedQty = roundQty(
      summaryRows.reduce((sum, r) => sum + Number(r.owned_qty || 0), 0),
    );

    const productIdsForAlloc =
      resolvedType === 'PRODUCT' && resolvedFkIds.length
        ? resolvedFkIds
        : summaryRows
            .filter((r) => r.item_type === 'PRODUCT' && Number.isInteger(Number(r.fk_id)))
            .map((r) => Number(r.fk_id));

    const reservedMap = await getReservedByProductIds(productIdsForAlloc, transaction);
    const reservedQty = roundQty(
      [...reservedMap.values()].reduce((sum, v) => sum + Number(v || 0), 0),
    );
    // CRITICAL RULE: Never clamp negative stock to zero!
    const availableQty = subQty(ownedQty, reservedQty);

    const batchRows = await sequelize.query(
      `
      SELECT s.id, s.batch_number, s.cost, s.date,
             GREATEST(0, s.qty - COALESCE(consumed.total_out, 0)) AS remaining_qty
      FROM stock_records s
      LEFT JOIN (${CONSUMED_BY_BATCH_CTE}) consumed ON consumed.source_batch_id = s.id
      WHERE s.status = 'ACTIVE' AND s."deletedAt" IS NULL
        AND s.movement_type = 'IN'
        AND (:sku IS NULL OR s.sku = :sku)
        AND (:itemType IS NULL OR s.item_type = :itemType)
        AND (:fkId IS NULL OR s.fk_id = :fkId)
        AND (:variantId IS NULL OR s.variant_id = :variantId)
        AND (s.qty - COALESCE(consumed.total_out, 0)) > 0
      ORDER BY s.date ASC, s.id ASC
      `,
      {
        replacements: {
          sku: sku || null,
          itemType: resolvedType,
          fkId: numericFkId,
          variantId: cleanVariant,
        },
        type: sequelize.QueryTypes.SELECT,
        transaction,
      },
    );

    const mappedBatches = batchRows.map((b) => ({
      id: Number(b.id),
      batch_number: b.batch_number,
      qty: roundQty(b.remaining_qty),
      cost: roundUnitCost(b.cost),
      date: b.date,
    }));

    const openBatchesTotalQty = roundQty(
      mappedBatches.reduce((sum, b) => sum + Number(b.qty || 0), 0),
    );
    const openBatchesTotalValue = mappedBatches.reduce(
      (sum, b) => sum + Number(b.qty || 0) * Number(b.cost || 0),
      0,
    );
    const referenceWeightedAvgUnitCost =
      openBatchesTotalQty > 0
        ? roundUnitCost(openBatchesTotalValue / openBatchesTotalQty)
        : null;

    return {
      success: true,
      sku,
      owned_qty: ownedQty,
      reserved_qty: reservedQty,
      available_qty: availableQty,
      unit: summaryRows[0]?.unit || catalogUnit || 'pcs',
      item_type: summaryRows[0]?.item_type || resolvedType || itemType,
      reference_weighted_avg_unit_cost: referenceWeightedAvgUnitCost,
      reference_only: true,
      batches: mappedBatches,
    };
  },

  /**
   * Read-only lookup of active stock movements and FIFO/UNMATCHED batch allocations
   * created by a specific conversion record.
   */
  async getMovementsByConversionRecordId(conversionRecordId, { transaction } = {}) {
    const recId = Number(conversionRecordId);
    if (!Number.isInteger(recId) || recId <= 0) return [];

    const rows = await Stock.findAll({
      where: {
        conversion_record_id: recId,
        status: 'ACTIVE',
      },
      include: Stock.associations?.batchAllocations
        ? [
            {
              model: StockBatchAllocation,
              as: 'batchAllocations',
              required: false,
            },
          ]
        : [],
      order: [
        ['movement_type', 'DESC'],
        ['id', 'ASC'],
      ],
      ...(transaction ? { transaction } : {}),
    });

    return rows.map((r) => (typeof r.toJSON === 'function' ? r.toJSON() : r));
  },

  refreshCurrentValues: refreshCurrentValueBulk,
};

export default InventoryCoreService;
