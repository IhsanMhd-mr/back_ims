import { Op } from 'sequelize';
import { Stock } from '../models/stock.model.js';
import { StockBatchAllocation } from '../models/stock-batch-allocation.model.js';
import { Product } from '../models/product.model.js';
import { Material } from '../models/mat.model.js';
import InventoryCoreService from '../modules/inventory-core/inventoryCore.service.js';
import { roundQty, subQty, addQty, roundUnitCost, toScaled4BigInt } from '../core/precision.js';

/**
 * Shared FIFO-consume / produce logic for Conversion and Production execute paths.
 *
 * Rules enforced:
 * 1. Aggregate inventory is allowed to become negative; insufficient receipt
 *    batches NEVER block production or conversion.
 * 2. Individual IN receipt batches NEVER become negative: consumption from any
 *    batch is capped at its current remainingQuantity under row lock.
 * 3. Any outbound quantity exceeding available FIFO batches is recorded
 *    explicitly as an outbound Stock movement (source_batch_id: null,
 *    tags: 'UNMATCHED_FIFO') AND an explicit StockBatchAllocation row with
 *    allocation_type = 'UNMATCHED'.
 * 4. Subsequent GRNs keep their full received quantity intact because prior
 *    UNMATCHED allocations have source_batch_id = null.
 * 5. Unmatched deficit fallback unit cost resolves strictly from:
 *    (a) latest active IN Stock batch cost (> 0) for (item_type, fk_id),
 *    (b) catalog Material/Product cost (> 0),
 *    (c) 0.
 */
async function resolveFallbackCost(line, transaction) {
  const itemType = String(line.item_type || 'MATERIAL').toUpperCase();
  const fkId = Number(line.fk_id) > 0 ? Number(line.fk_id) : null;
  if (!fkId) return 0;

  const latestInBatch = await Stock.findOne({
    where: {
      item_type: itemType,
      fk_id: fkId,
      movement_type: 'IN',
      status: 'ACTIVE',
      cost: { [Op.gt]: 0 },
    },
    attributes: ['cost'],
    order: [
      ['date', 'DESC'],
      ['id', 'DESC'],
    ],
    transaction,
  });
  if (latestInBatch && Number(latestInBatch.cost) > 0) {
    return roundUnitCost(latestInBatch.cost);
  }

  const Model = itemType === 'MATERIAL' ? Material : Product;
  const item = await Model.findByPk(fkId, { attributes: ['cost'], transaction });
  if (item && Number(item.cost) > 0) {
    return roundUnitCost(item.cost);
  }

  return 0;
}

export async function consumeFIFO(
  lines,
  { transaction, batchNumber, source, buildDescription, createdBy = null, conversionRecordId = null },
) {
  const outMovements = [];
  const batchAllocations = [];
  let exactTotalCostScaled8 = 0n;
  let matchedCostScaled8 = 0n;
  let unmatchedCostScaled8 = 0n;
  let totalMatchedQty = 0;
  let totalUnmatchedQty = 0;
  const dateStr = new Date().toISOString().split('T')[0];

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
    const line = lines[lineIdx];
    const itemType = String(line.item_type || 'MATERIAL').toUpperCase();
    const fkId = Number(line.fk_id);
    let remainingNeeded = roundQty(line.qty);
    if (!Number.isFinite(remainingNeeded) || remainingNeeded <= 0) {
      const err = new Error(`Consumption quantity for ${line.sku} must be greater than zero`);
      err.status = 400;
      err.code = 'INVALID_OUT_QUANTITY';
      throw err;
    }

    const batches = await InventoryCoreService.getAvailableBatches({
      itemType,
      fkId,
      transaction,
      lock: true,
    });

    for (const batch of batches) {
      if (remainingNeeded <= 0) break;
      if (batch.remainingQuantity <= 0) continue;

      const qtyToRemove = roundQty(Math.min(batch.remainingQuantity, remainingNeeded));
      if (qtyToRemove <= 0) continue;

      const unitCost = roundUnitCost(batch.cost || 0);
      const sliceScaled8 = toScaled4BigInt(qtyToRemove) * toScaled4BigInt(unitCost);
      exactTotalCostScaled8 += sliceScaled8;
      matchedCostScaled8 += sliceScaled8;

      const outMovement = await Stock.create(
        {
          item_type: itemType,
          fk_id: fkId || batch.fkId,
          sku: line.sku || batch.sku,
          variant_id: line.variant_id || batch.variantId || null,
          item_name: line.item_name || batch.itemName || line.sku,
          batch_number: batchNumber,
          source_batch_id: batch.sourceBatchId,
          ...(conversionRecordId != null
            ? {
                conversion_record_id: Number(conversionRecordId),
                conversion_movement_slot: `OUT:${lineIdx}:${itemType}:${fkId || batch.fkId}:BATCH:${batch.sourceBatchId}`,
              }
            : {}),
          qty: qtyToRemove,
          unit: line.unit || batch.unit || 'pcs',
          cost: unitCost,
          date: dateStr,
          movement_type: 'OUT',
          source,
          description: buildDescription(line),
          status: 'ACTIVE',
          createdBy,
        },
        { transaction },
      );

      const alloc = await StockBatchAllocation.create(
        {
          outbound_stock_record_id: outMovement.id,
          source_batch_id: batch.sourceBatchId,
          item_type: itemType,
          fk_id: fkId || batch.fkId,
          allocated_qty: qtyToRemove,
          unit_cost: unitCost,
          allocation_type: 'FIFO_BATCH',
          status: 'ACTIVE',
        },
        { transaction },
      );

      outMovements.push(outMovement);
      batchAllocations.push(alloc);
      totalMatchedQty = addQty(totalMatchedQty, qtyToRemove);
      remainingNeeded = subQty(remainingNeeded, qtyToRemove);
    }

    // Explicitly record unmatched outbound portion when aggregate stock goes negative
    if (remainingNeeded > 0) {
      const cleanUnmatchedQty = roundQty(remainingNeeded);
      const fallbackCost = await resolveFallbackCost(line, transaction);
      const unmatchedScaled8 = toScaled4BigInt(cleanUnmatchedQty) * toScaled4BigInt(fallbackCost);
      exactTotalCostScaled8 += unmatchedScaled8;
      unmatchedCostScaled8 += unmatchedScaled8;

      const unmatchedMovement = await Stock.create(
        {
          item_type: itemType,
          fk_id: fkId,
          sku: line.sku,
          variant_id: line.variant_id || null,
          item_name: line.item_name || line.sku,
          batch_number: batchNumber,
          source_batch_id: null,
          ...(conversionRecordId != null
            ? {
                conversion_record_id: Number(conversionRecordId),
                conversion_movement_slot: `OUT:${lineIdx}:${itemType}:${fkId}:UNMATCHED`,
              }
            : {}),
          qty: cleanUnmatchedQty,
          unit: line.unit || 'pcs',
          cost: fallbackCost,
          tags: 'UNMATCHED_FIFO',
          date: dateStr,
          movement_type: 'OUT',
          source,
          description: `${buildDescription(line)} [Unmatched FIFO deficit]`,
          status: 'ACTIVE',
          createdBy,
        },
        { transaction },
      );

      const unmatchedAlloc = await StockBatchAllocation.create(
        {
          outbound_stock_record_id: unmatchedMovement.id,
          source_batch_id: null,
          item_type: itemType,
          fk_id: fkId,
          allocated_qty: cleanUnmatchedQty,
          unit_cost: fallbackCost,
          allocation_type: 'UNMATCHED',
          status: 'ACTIVE',
        },
        { transaction },
      );

      outMovements.push(unmatchedMovement);
      batchAllocations.push(unmatchedAlloc);
      totalUnmatchedQty = addQty(totalUnmatchedQty, cleanUnmatchedQty);
      remainingNeeded = 0;
    }
  }

  return {
    outMovements,
    batchAllocations,
    totalCost: roundUnitCost(Number(exactTotalCostScaled8) / 1e8),
    exactTotalCostScaled8,
    matchedCostScaled8,
    unmatchedCostScaled8,
    matchedQty: totalMatchedQty,
    unmatchedQty: totalUnmatchedQty,
  };
}

export async function produceStock(
  lines,
  { transaction, batchNumber, source, buildDescription, createdBy = null, conversionRecordId = null },
) {
  const inMovements = [];
  let exactProducedValueScaled8 = 0n;
  const dateStr = new Date().toISOString().split('T')[0];

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
    const line = lines[lineIdx];
    const itemType = String(line.item_type || 'PRODUCT').toUpperCase();
    const fkId = Number(line.fk_id);

    const rawTranches =
      Array.isArray(line.tranches) && line.tranches.length > 0
        ? line.tranches
        : [{ qty: line.qty, cost: line.cost || 0 }];

    for (let trancheIdx = 0; trancheIdx < rawTranches.length; trancheIdx += 1) {
      const tranche = rawTranches[trancheIdx];
      const qty = roundQty(tranche.qty);
      if (!Number.isFinite(qty) || qty <= 0) {
        const err = new Error(`Output quantity for ${line.sku} must be greater than zero`);
        err.status = 400;
        err.code = 'INVALID_IN_QUANTITY';
        throw err;
      }

      const unitCost = roundUnitCost(tranche.cost || 0);
      exactProducedValueScaled8 += toScaled4BigInt(qty) * toScaled4BigInt(unitCost);

      const baseDesc = buildDescription(line);
      const description =
        rawTranches.length > 1
          ? `${baseDesc} [Cost tranche ${trancheIdx + 1}/${rawTranches.length}]`
          : baseDesc;

      const inMovement = await Stock.create(
        {
          item_type: itemType,
          fk_id: fkId,
          sku: line.sku,
          variant_id: line.variant_id || null,
          item_name: line.item_name || line.sku,
          batch_number: batchNumber,
          ...(conversionRecordId != null
            ? {
                conversion_record_id: Number(conversionRecordId),
                conversion_movement_slot: `IN:${lineIdx}:${itemType}:${fkId}:T${trancheIdx + 1}`,
              }
            : {}),
          qty,
          unit: line.unit || 'pcs',
          cost: unitCost,
          date: dateStr,
          movement_type: 'IN',
          source,
          description,
          status: 'ACTIVE',
          createdBy,
        },
        { transaction },
      );

      inMovements.push(inMovement);
    }
  }

  return { inMovements, exactProducedValueScaled8 };
}
