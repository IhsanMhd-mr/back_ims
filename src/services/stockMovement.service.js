import { Stock } from '../models/stock.model.js';
import { StockBatchAllocation } from '../models/stock-batch-allocation.model.js';
import { Product } from '../models/product.model.js';
import { Material } from '../models/mat.model.js';
import InventoryCoreService from '../modules/inventory-core/inventoryCore.service.js';
import { roundQty, subQty, addQty, roundMoney } from '../core/precision.js';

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
 */
async function resolveFallbackCost(line, transaction) {
  if (Number(line.cost) > 0) return roundMoney(line.cost);
  const fkId = Number(line.fk_id) > 0 ? Number(line.fk_id) : null;
  if (!fkId) return 0;
  const Model = String(line.item_type).toUpperCase() === 'MATERIAL' ? Material : Product;
  const item = await Model.findByPk(fkId, { attributes: ['cost'], transaction });
  return roundMoney(item?.cost || 0);
}

export async function consumeFIFO(
  lines,
  { transaction, batchNumber, source, buildDescription, createdBy = null },
) {
  const outMovements = [];
  const batchAllocations = [];
  let totalCost = 0;
  let totalMatchedQty = 0;
  let totalUnmatchedQty = 0;
  const dateStr = new Date().toISOString().split('T')[0];

  for (const line of lines) {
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

    let lineCost = 0;

    for (const batch of batches) {
      if (remainingNeeded <= 0) break;
      if (batch.remainingQuantity <= 0) continue;

      const qtyToRemove = Math.min(batch.remainingQuantity, remainingNeeded);
      if (qtyToRemove <= 0) continue;

      const unitCost = roundMoney(batch.cost || 0);
      lineCost += qtyToRemove * unitCost;

      const outMovement = await Stock.create(
        {
          item_type: itemType,
          fk_id: fkId || batch.fkId,
          sku: line.sku || batch.sku,
          variant_id: line.variant_id || batch.variantId || null,
          item_name: line.item_name || batch.itemName || line.sku,
          batch_number: batchNumber,
          source_batch_id: batch.sourceBatchId,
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
      const fallbackCost = await resolveFallbackCost(line, transaction);
      lineCost += remainingNeeded * fallbackCost;

      const unmatchedMovement = await Stock.create(
        {
          item_type: itemType,
          fk_id: fkId,
          sku: line.sku,
          variant_id: line.variant_id || null,
          item_name: line.item_name || line.sku,
          batch_number: batchNumber,
          source_batch_id: null,
          qty: remainingNeeded,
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
          allocated_qty: remainingNeeded,
          unit_cost: fallbackCost,
          allocation_type: 'UNMATCHED',
          status: 'ACTIVE',
        },
        { transaction },
      );

      outMovements.push(unmatchedMovement);
      batchAllocations.push(unmatchedAlloc);
      totalUnmatchedQty = addQty(totalUnmatchedQty, remainingNeeded);
      remainingNeeded = 0;
    }

    totalCost += lineCost;
  }

  return {
    outMovements,
    batchAllocations,
    totalCost: roundMoney(totalCost),
    matchedQty: totalMatchedQty,
    unmatchedQty: totalUnmatchedQty,
  };
}

export async function produceStock(
  lines,
  { transaction, batchNumber, source, buildDescription, createdBy = null },
) {
  const inMovements = [];
  const dateStr = new Date().toISOString().split('T')[0];

  for (const line of lines) {
    const qty = roundQty(line.qty);
    if (!Number.isFinite(qty) || qty <= 0) {
      const err = new Error(`Output quantity for ${line.sku} must be greater than zero`);
      err.status = 400;
      err.code = 'INVALID_IN_QUANTITY';
      throw err;
    }

    const inMovement = await Stock.create(
      {
        item_type: String(line.item_type || 'PRODUCT').toUpperCase(),
        fk_id: Number(line.fk_id),
        sku: line.sku,
        variant_id: line.variant_id || null,
        item_name: line.item_name || line.sku,
        batch_number: batchNumber,
        qty,
        unit: line.unit || 'pcs',
        cost: roundMoney(line.cost || 0),
        date: dateStr,
        movement_type: 'IN',
        source,
        description: buildDescription(line),
        status: 'ACTIVE',
        createdBy,
      },
      { transaction },
    );

    inMovements.push(inMovement);
  }

  return { inMovements };
}
