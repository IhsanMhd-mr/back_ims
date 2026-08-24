import { Stock } from '../models/stock.model.js';

/**
 * Shared FIFO-consume / produce logic for Conversion and Production execute
 * paths (previously duplicated near-identically in conversion.controller.js
 * and production.repository.js — including the same bug, see below).
 *
 * D2/D3 fix (docs/KNOWN_ISSUES.md, both P0 DATA CORRUPTION): the old code
 * wrote a new OUT Stock row for consumed quantity AND mutated the source
 * batch's own `qty` down by the same amount. On-hand is SUM(IN) - SUM(OUT)
 * over ACTIVE rows elsewhere in this app, so that double-counted the
 * deduction. Naively deleting the mutation isn't enough on its own, though —
 * the mutation was also how a batch's remaining quantity was tracked
 * *between* separate executions. The real fix: `Stock.source_batch_id` links
 * each OUT row to the specific IN batch it drew from; a batch's remaining
 * quantity is a COMPUTED value (batch.qty - SUM(OUT.qty WHERE
 * source_batch_id = batch.id)), never written back onto the original row.
 */

/**
 * FIFO-consume stock for a set of lines being used up (materials/inputs).
 * Writes one OUT Stock row per FIFO batch touched.
 *
 * @param {Array<{sku: string, item_type: string, qty: number, unit?: string,
 *   fk_id?: number, variant_id?: string, item_name?: string}>} lines
 * @param {Object} opts
 * @param {import('sequelize').Transaction} opts.transaction
 * @param {string} opts.batchNumber - shared batch_number for every row this call creates
 * @param {string} opts.source - Stock.source value (e.g. 'PRODUCTION')
 * @param {(line: object) => string} opts.buildDescription
 * @param {number|null} [opts.createdBy]
 * @returns {Promise<{ outMovements: Array, totalCost: number }>}
 */
export async function consumeFIFO(lines, { transaction, batchNumber, source, buildDescription, createdBy = null }) {
  const outMovements = [];
  let totalCost = 0;

  for (const line of lines) {
    // Batches with remaining qty, computed via the source_batch_id linkage —
    // never a stored/mutated qty column. movement_type: 'IN' filters out any
    // OUT rows that would otherwise match on sku/item_type/status alone.
    const batches = await Stock.sequelize.query(
      `
      SELECT s.id, s.cost, s.date,
             s.qty - COALESCE(consumed.total_out, 0) AS remaining_qty
      FROM stock_records s
      LEFT JOIN (
        SELECT source_batch_id, SUM(qty) AS total_out
        FROM stock_records
        WHERE movement_type = 'OUT' AND source_batch_id IS NOT NULL
        GROUP BY source_batch_id
      ) consumed ON consumed.source_batch_id = s.id
      WHERE s.sku = :sku AND s.item_type = :itemType AND s.status = 'ACTIVE'
        AND s.movement_type = 'IN'
        AND (s.qty - COALESCE(consumed.total_out, 0)) > 0
      ORDER BY s.date ASC, s.id ASC
      `,
      {
        replacements: { sku: line.sku, itemType: line.item_type },
        type: Stock.sequelize.QueryTypes.SELECT,
        transaction,
      },
    );

    let remainingNeeded = line.qty;
    let lineCost = 0;

    for (const batch of batches) {
      if (remainingNeeded <= 0) break;

      const batchRemaining = Number(batch.remaining_qty);
      const qtyToRemove = Math.min(batchRemaining, remainingNeeded);
      if (qtyToRemove <= 0) continue;

      lineCost += qtyToRemove * (Number(batch.cost) || 0);

      const outMovement = await Stock.create(
        {
          item_type: line.item_type,
          fk_id: line.fk_id,
          sku: line.sku,
          variant_id: line.variant_id,
          item_name: line.item_name,
          batch_number: batchNumber,
          source_batch_id: batch.id,
          qty: qtyToRemove,
          unit: line.unit,
          cost: batch.cost,
          date: new Date().toISOString().split('T')[0],
          movement_type: 'OUT',
          source,
          description: buildDescription(line),
          status: 'ACTIVE',
          createdBy,
        },
        { transaction },
      );

      outMovements.push(outMovement);
      remainingNeeded -= qtyToRemove;
    }

    totalCost += lineCost;
  }

  return { outMovements, totalCost };
}

/**
 * Create IN Stock rows for produced/output lines. No FIFO involved — this is
 * new stock, not drawn from an existing batch, so no source_batch_id.
 *
 * @param {Array<{sku: string, item_type: string, qty: number, unit?: string,
 *   fk_id?: number, variant_id?: string, item_name?: string, cost?: number}>} lines
 * @param {Object} opts
 * @param {import('sequelize').Transaction} opts.transaction
 * @param {string} opts.batchNumber
 * @param {string} opts.source
 * @param {(line: object) => string} opts.buildDescription
 * @param {number|null} [opts.createdBy]
 * @returns {Promise<{ inMovements: Array }>}
 */
export async function produceStock(lines, { transaction, batchNumber, source, buildDescription, createdBy = null }) {
  const inMovements = [];

  for (const line of lines) {
    const inMovement = await Stock.create(
      {
        item_type: line.item_type,
        fk_id: line.fk_id,
        sku: line.sku,
        variant_id: line.variant_id,
        item_name: line.item_name,
        batch_number: batchNumber,
        qty: line.qty,
        unit: line.unit,
        cost: line.cost || 0,
        date: new Date().toISOString().split('T')[0],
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
