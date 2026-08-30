import { InventoryTransactionHistory } from '../models/inventory-transaction.model.js';
import InventoryTransactionRepo from '../repositories/inventory-transaction.repository.js';
import StockRepo from '../repositories/stock.repository.js';
import { ProductRepo } from '../repositories/product.repository.js';
import MaterialRepo from '../repositories/mat.repository.js';
import sequelize from '../config/db.js';
import { cache } from '../utils/cache.js';
import { lockAndValidateInventoryMovements, lockAndValidateSourceBatches, getInventoryBalanceSnapshots, ProductInventoryError } from '../services/productInventory.service.js';
import InventoryTransactionLine from '../models/inventory-transaction-line.model.js';
import { normalizeInventoryTransactionLines, InventoryTransactionLineError } from '../services/inventoryTransactionLine.service.js';
import { Stock } from '../models/stock.model.js';

// All GET responses that list/read inventory transactions are tagged with this
// so approve/create/reject can invalidate them in one call instead of going
// stale for up to DEFAULT_CACHE_TTL seconds (was I5/S7 in KNOWN_ISSUES.md —
// cacheMiddleware never had its writes paired with an invalidation).
const CACHE_TAG = 'inventory-transactions';

const getTransactionStockRecords = async (transaction) => {
  const linked = await Stock.findAll({
    where: { inventory_transaction_id: transaction.id },
    order: [['id', 'ASC']],
  });
  // Legacy documents have no durable lineage column. Retain their historical
  // batch-number lookup only as a backwards-compatible fallback.
  return linked.length
    ? linked
    : Stock.findAll({ where: { batch_number: transaction.transaction_number }, order: [['id', 'ASC']] });
};

const statusFilter = (value) => ['DRAFT', 'APPROVED', 'REJECTED'].includes(String(value || '').toUpperCase())
  ? String(value).toUpperCase()
  : undefined;

const InventoryTransactionController = {
  // Create a new inventory transaction (DRAFT status)
  // Body: { transaction_type, transaction_date, vendor_id, customer_id, lines[], remarks, reason, created_by }
  create: async (req, res) => {
    let t;
    let idempotencyKey;
    try {
      const {
        transaction_type,
        transaction_date,
        transaction_number,
        vendor_id,
        vendor_name,
        customer_id,
        customer_name,
        lines = [],
        remarks,
        reason,
        created_by,
      } = req.body;

      // Validation
      if (!transaction_type) {
        return res.status(400).json({
          success: false,
          message: 'transaction_type is required',
        });
      }

      if (!['GRN', 'CUSTOMER_RETURN', 'VENDOR_RETURN', 'WASTAGE', 'ADJUSTMENT'].includes(transaction_type)) {
        return res.status(400).json({
          success: false,
          message: 'Invalid transaction_type',
        });
      }

      if (!Array.isArray(lines) || lines.length === 0) {
        return res.status(400).json({
          success: false,
          message: 'lines array is required and cannot be empty',
        });
      }

      idempotencyKey = String(req.get('Idempotency-Key') || req.body.idempotency_key || '').trim() || null;
      t = await sequelize.transaction();
      if (idempotencyKey) {
        const existing = await InventoryTransactionHistory.findOne({
          where: { idempotency_key: idempotencyKey },
          transaction: t,
          lock: t.LOCK.UPDATE,
        });
        if (existing) {
          await t.commit();
          return res.status(200).json({
            success: true,
            message: 'Inventory transaction already created for this request',
            data: existing,
            idempotent: true,
          });
        }
      }
      const normalizedLines = await normalizeInventoryTransactionLines(lines, t);
      if (transaction_type === 'ADJUSTMENT') {
        const snapshots = await getInventoryBalanceSnapshots(
          normalizedLines.map((line) => line.source),
          t,
        );
        normalizedLines.forEach((line) => {
          const snapshot = snapshots.get(`${line.record.item_type}:${line.record.fk_id}`);
          const countedQuantity = Number(line.source.adjusted_qty);
          if (!Number.isFinite(countedQuantity) || countedQuantity < 0) {
            throw new InventoryTransactionLineError(`Actual count must be zero or greater at line ${line.record.line_number}`);
          }
          line.source.current_qty = snapshot.owned;
          line.source.owned_snapshot = snapshot.owned;
          line.source.reserved_snapshot = snapshot.reserved;
          line.source.adjusted_qty = countedQuantity;
          line.record.system_owned_snapshot = snapshot.owned;
          line.record.reserved_snapshot = snapshot.reserved;
          line.record.counted_quantity = countedQuantity;
          line.record.counted_at = new Date();
          line.record.line_data = { ...line.source };
        });
      }
      const canonicalLines = normalizedLines.map((line) => line.source);

      // Create transaction plus normalized lines atomically. The legacy JSON
      // snapshot remains readable until every reader has migrated.
      const transactionData = {
        transaction_number: transaction_number || `${transaction_type}-${Date.now()}`,
        idempotency_key: idempotencyKey,
        transaction_type,
        transaction_date: transaction_date || new Date(),
        status: 'DRAFT',
        vendor_id,
        vendor_name,
        customer_id,
        customer_name,
        remarks,
        reason,
        transaction_lines: canonicalLines,
        total_items: canonicalLines.length,
        created_by,
      };

      const newTransaction = await InventoryTransactionRepo.create(transactionData, { transaction: t });
      await InventoryTransactionLine.bulkCreate(
        normalizedLines.map((line) => ({ ...line.record, inventory_transaction_id: newTransaction.id })),
        { transaction: t, validate: true },
      );

      await t.commit();
      await cache.invalidateTag(CACHE_TAG);
      return res.status(201).json({
        success: true,
        message: 'Inventory transaction created successfully',
        data: newTransaction,
      });
    } catch (error) {
      if (t && !t.finished) await t.rollback();
      // Concurrent retries may both pass the first lookup. The unique index is
      // the final arbiter; return the already-created document rather than a
      // duplicate or a misleading server error.
      if (idempotencyKey && error?.name === 'SequelizeUniqueConstraintError') {
        const existing = await InventoryTransactionHistory.findOne({ where: { idempotency_key: idempotencyKey } });
        if (existing) {
          return res.status(200).json({ success: true, message: 'Inventory transaction already created for this request', data: existing, idempotent: true });
        }
      }
      console.error('[InventoryTransactionController] Create error:', error);
      return res.status(error.status || (error instanceof InventoryTransactionLineError ? 400 : 500)).json({
        success: false,
        message: error.message || 'Failed to create transaction',
        code: error.code,
        details: error.details,
      });
    }
  },

  // Get transaction by ID
  getById: async (req, res) => {
    try {
      res.locals.cacheTags = [CACHE_TAG];
      const { id } = req.params;
      const transaction = await InventoryTransactionRepo.getById(id);

      if (!transaction) {
        return res.status(404).json({
          success: false,
          message: 'Transaction not found',
        });
      }

      return res.status(200).json({
        success: true,
        data: transaction,
      });
    } catch (error) {
      console.error('[InventoryTransactionController] GetById error:', error);
      return res.status(500).json({
        success: false,
        message: error.message || 'Failed to fetch transaction',
      });
    }
  },

  // Get all transactions
  getAll: async (req, res) => {
    try {
      res.locals.cacheTags = [CACHE_TAG];
      const { transaction_type, status, created_by } = req.query;
      const filters = {};
      if (transaction_type) filters.transaction_type = transaction_type;
      if (status) filters.status = status;
      if (created_by) filters.created_by = created_by;

      const transactions = await InventoryTransactionRepo.getAll(filters);

      return res.status(200).json({
        success: true,
        data: transactions,
      });
    } catch (error) {
      console.error('[InventoryTransactionController] GetAll error:', error);
      return res.status(500).json({
        success: false,
        message: error.message || 'Failed to fetch transactions',
      });
    }
  },

  // Get pending transactions. Optional query params: `search` (substring match
  // on transaction_number), `created_by` (advanced filter by user).
  getPending: async (req, res) => {
    try {
      res.locals.cacheTags = [CACHE_TAG];
      const { search, created_by } = req.query;
      const transactions = await InventoryTransactionRepo.getPending({ search, created_by });

      return res.status(200).json({
        success: true,
        data: transactions,
      });
    } catch (error) {
      console.error('[InventoryTransactionController] GetPending error:', error);
      return res.status(500).json({
        success: false,
        message: error.message || 'Failed to fetch pending transactions',
      });
    }
  },

  // Approve transaction - creates stock records
  approve: async (req, res) => {
    const t = await sequelize.transaction();

    try {
      const { id } = req.params;
      const { approved_by, approval_remarks } = req.body;

      // ─────────────────────────────────────────────
      // 1. Fetch transaction (LOCKED)
      // ─────────────────────────────────────────────
      const transaction = await InventoryTransactionRepo.getById(id, {
        transaction: t,
        lock: t.LOCK.UPDATE
      });

      if (!transaction) {
        await t.rollback();
        return res.status(404).json({
          success: false,
          message: 'Transaction not found',
        });
      }

      if (transaction.status !== 'DRAFT') {
        await t.rollback();
        return res.status(400).json({
          success: false,
          message: `Cannot approve transaction with status: ${transaction.status}`,
        });
      }

      const persistedLines = await InventoryTransactionLine.findAll({
        where: { inventory_transaction_id: transaction.id },
        order: [['line_number', 'ASC']],
        transaction: t,
        lock: t.LOCK.UPDATE,
      });
      // Existing documents created before normalized lines continue to approve
      // through their immutable JSON snapshot. New documents always use the
      // normalized line identity and gain ledger lineage below.
      const lines = persistedLines.length
        ? persistedLines.map((line) => ({
          ...line.line_data,
          _lineId: line.id,
          _ownedSnapshot: line.system_owned_snapshot,
          _reservedSnapshot: line.reserved_snapshot,
        }))
        : (Array.isArray(transaction.transaction_lines) ? transaction.transaction_lines : []);

      if (lines.length === 0) {
        await t.rollback();
        return res.status(400).json({
          success: false,
          message: 'No transaction lines to process',
        });
      }

      // ─────────────────────────────────────────────
      // 2. Transaction type config
      // ─────────────────────────────────────────────
      const typeConfig = {
        GRN: { source: 'PURCHASE', movement: 'IN' },
        CUSTOMER_RETURN: { source: 'CUSTOMER_RETURN', movement: 'IN' },
        VENDOR_RETURN: { source: 'VENDOR_RETURN', movement: 'OUT' },
        WASTAGE: { source: 'WASTAGE', movement: 'OUT' },
        ADJUSTMENT: { source: 'ADJUSTMENT', movement: null },
      };

      const config = typeConfig[transaction.transaction_type];
      if (!config) {
        throw new Error(`Unsupported transaction type: ${transaction.transaction_type}`);
      }

      // ─────────────────────────────────────────────
      // 3. Build stock entries
      // ─────────────────────────────────────────────
      const stockEntries = [];

      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];

        let productId =
          Number(line.product_id) ||
          Number(line.fk_id) ||
          null;

        // Fallback: look up by code if ID is missing
        if (!productId && line.product_code) {
          // `type` is the canonical identity chosen by the shared picker.
          // SKU prefixes are display data and cannot safely distinguish a
          // material from a product.
          const isProduct = String(line.type || 'PRODUCT').toUpperCase() !== 'MATERIAL';
          
          if (isProduct) {
            // Try product lookup
            const productResult = await ProductRepo.getByCode(line.product_code);
            if (productResult?.success && productResult.data) {
              productId = productResult.data.id;
            }
          } else {
            // Try material lookup
            const materialResult = await MaterialRepo.getByCode(line.product_code);
            if (materialResult?.success && materialResult.data) {
              productId = materialResult.data.id;
            }
          }
        }

        if (!productId) {
          throw new Error(`Invalid product/material reference at line ${i + 1}: ${line.product_code}`);
        }

        // Determine movement (adjustment logic)
        let movement = config.movement;
        let qty = Number(line.qty || 0);

        if (transaction.transaction_type === 'ADJUSTMENT') {
          const variance =
            Number(line.adjusted_qty || 0) -
            Number(line.current_qty || 0);

          if (variance === 0) continue; // no stock impact

          movement = variance > 0 ? 'IN' : 'OUT';
          qty = Math.abs(variance);
        }

        if (qty <= 0) {
          throw new Error(`Invalid quantity at line ${i + 1}`);
        }

        stockEntries.push({
          item_type: line.type || 'PRODUCT',
          fk_id: productId,
          sku: line.product_code || line.product_sku,
          variant_id: line.variant_id || null,
          item_name: line.product_name,
          batch_number: line.batch_number || transaction.transaction_number,
          description: transaction.remarks || approval_remarks,
          cost: Number(line.purchase_cost || 0),
          date: transaction.transaction_date,
          qty,
          unit: line.unit,
          movement_type: movement,
          source: config.source,
          source_batch_id: Number(line.source_batch_id) || null,
          inventory_transaction_id: transaction.id,
          inventory_transaction_line_id: line._lineId || null,
          approver_id: approved_by,
          status: 'ACTIVE',
          createdBy: transaction.created_by,
        });
      }

      if (!stockEntries.length && transaction.transaction_type !== 'ADJUSTMENT') {
        throw new Error('No valid stock movements generated');
      }

      // A no-variance physical count still has to lock and compare the exact
      // identities before it can be marked APPROVED, but writes no meaningless
      // zero-quantity ledger row.
      const validationEntries = stockEntries.length ? stockEntries : lines.map((line) => ({
        item_type: line.type || 'PRODUCT',
        fk_id: Number(line.fk_id || line.product_id),
        qty: 0,
        movement_type: 'IN',
      }));
      const lockedBalances = await lockAndValidateInventoryMovements(validationEntries, t);
      const sourceBatches = await lockAndValidateSourceBatches(stockEntries, t);
      stockEntries.forEach((entry) => {
        if (entry.source_batch_id) entry.cost = Number(sourceBatches.get(entry.source_batch_id)?.cost || entry.cost || 0);
      });
      if (transaction.transaction_type === 'ADJUSTMENT' && persistedLines.length) {
        const staleLines = lines.flatMap((line, index) => {
          const balance = lockedBalances.get(`${String(line.type || 'PRODUCT').toUpperCase()}:${Number(line.fk_id || line.product_id)}`);
          const ownedSnapshot = Number(line._ownedSnapshot);
          const reservedSnapshot = Number(line._reservedSnapshot);
          if (!balance || balance.owned !== ownedSnapshot || balance.reserved !== reservedSnapshot) {
            return [{
              line: index + 1,
              item_type: line.type || 'PRODUCT',
              fk_id: Number(line.fk_id || line.product_id),
              counted_owned: ownedSnapshot,
              current_owned: balance?.owned ?? 0,
              counted_reserved: reservedSnapshot,
              current_reserved: balance?.reserved ?? 0,
            }];
          }
          return [];
        });
        if (staleLines.length) {
          throw new ProductInventoryError('Stock changed after the physical count. Recount the affected item(s) before approval.', 409, 'ADJUSTMENT_SNAPSHOT_STALE', staleLines);
        }
      }

      // ─────────────────────────────────────────────
      // 4. Persist stock
      // ─────────────────────────────────────────────
      if (stockEntries.length) {
        const stockResult = await StockRepo.bulkCreateStockEntries(
          stockEntries,
          { transaction: t }
        );

        if (!stockResult?.success) {
          throw new Error(stockResult?.message || 'Stock creation failed');
        }
      }

      // ─────────────────────────────────────────────
      // 5. Update transaction status
      // ─────────────────────────────────────────────
      await InventoryTransactionRepo.updateStatus(
        id,
        'APPROVED',
        {
          user_id: approved_by,
          remarks: approval_remarks,
        },
        { transaction: t }
      );

      await t.commit();
      await cache.invalidateTag(CACHE_TAG);

      return res.status(200).json({
        success: true,
        message: 'Transaction approved and stock updated',
        data: {
          transaction_id: id,
          stock_records_created: stockEntries.length,
        },
      });

    } catch (error) {
      if (!t.finished) await t.rollback();
      console.error('[InventoryTransactionController] Approve error:', error);

      return res.status(error.status || 500).json({
        success: false,
        message: error.message || 'Failed to approve transaction',
        code: error.code,
        details: error.details,
      });
    }
  },

  // Reject transaction
  reject: async (req, res) => {
    const t = await sequelize.transaction();
    try {
      const { id } = req.params;
      const { rejected_by, approval_remarks } = req.body;

      const transaction = await InventoryTransactionRepo.getById(id, {
        transaction: t,
        lock: t.LOCK.UPDATE,
      });
      if (!transaction) {
        await t.rollback();
        return res.status(404).json({
          success: false,
          message: 'Transaction not found',
        });
      }

      if (transaction.status !== 'DRAFT') {
        await t.rollback();
        return res.status(400).json({
          success: false,
          message: `Cannot reject transaction with status: ${transaction.status}`,
        });
      }

      // Update status to REJECTED
      await InventoryTransactionRepo.updateStatus(id, 'REJECTED', {
        user_id: rejected_by,
        remarks: approval_remarks,
      }, { transaction: t });
      await t.commit();
      await cache.invalidateTag(CACHE_TAG);

      return res.status(200).json({
        success: true,
        message: 'Transaction rejected',
        data: { transaction_id: id },
      });
    } catch (error) {
      if (!t.finished) await t.rollback();
      console.error('[InventoryTransactionController] Reject error:', error);
      return res.status(500).json({
        success: false,
        message: error.message || 'Failed to reject transaction',
        code: error.code,
        details: error.details,
      });
    }
  },

  // Get approval history for a transaction
  getApprovalHistory: async (req, res) => {
    try {
      res.locals.cacheTags = [CACHE_TAG];
      const { id } = req.params;

      const transaction = await InventoryTransactionRepo.getById(id);
      if (!transaction) {
        return res.status(404).json({
          success: false,
          message: 'Transaction not found',
        });
      }

      const stockRecords = await getTransactionStockRecords(transaction);

      // Build approval history
      const approvalHistory = [];

      // Add creation record
      if (transaction.created_by) {
        approvalHistory.push({
          action: 'CREATED',
          user_id: transaction.created_by,
          action_date: transaction.createdAt,
          remarks: 'Transaction created in DRAFT status',
          status: 'DRAFT',
        });
      }

      // Add approval record
      if (transaction.approved_by && transaction.status === 'APPROVED') {
        approvalHistory.push({
          action: 'APPROVED',
          user_id: transaction.approved_by,
          action_date: transaction.approved_at || transaction.updatedAt,
          remarks: transaction.approval_remarks || 'Transaction approved',
          status: 'APPROVED',
          stock_records_count: stockRecords?.length || 0,
        });
      }

      // Add rejection record
      if (transaction.rejected_by && transaction.status === 'REJECTED') {
        approvalHistory.push({
          action: 'REJECTED',
          user_id: transaction.rejected_by,
          action_date: transaction.rejected_at || transaction.updatedAt,
          remarks: transaction.approval_remarks || 'Transaction rejected',
          status: 'REJECTED',
        });
      }

      return res.status(200).json({
        success: true,
        data: {
          transaction_id: id,
          transaction_number: transaction.transaction_number,
          current_status: transaction.status,
          approval_history: approvalHistory,
        },
      });
    } catch (error) {
      console.error('[InventoryTransactionController] GetApprovalHistory error:', error);
      return res.status(500).json({
        success: false,
        message: error.message || 'Failed to fetch approval history',
      });
    }
  },

  // View extensive approval history details
  viewApprovalHistory: async (req, res) => {
    try {
      res.locals.cacheTags = [CACHE_TAG];
      const { id } = req.params;

      const transaction = await InventoryTransactionRepo.getById(id);
      if (!transaction) {
        return res.status(404).json({
          success: false,
          message: 'Transaction not found',
        });
      }

      const stockRecords = await getTransactionStockRecords(transaction);

      // Build extensive approval history
      const approvalDetails = [];

      // Creation detail
      if (transaction.created_by) {
        approvalDetails.push({
          action: 'CREATED',
          user_id: transaction.created_by,
          timestamp: transaction.createdAt,
          status: 'DRAFT',
          remarks: 'Transaction created in DRAFT status',
          type: transaction.transaction_type,
          total_items: transaction.total_items,
        });
      }

      // Approval detail
      if (transaction.approved_by && transaction.status === 'APPROVED') {
        approvalDetails.push({
          action: 'APPROVED',
          user_id: transaction.approved_by,
          timestamp: transaction.approved_at || transaction.updatedAt,
          status: 'APPROVED',
          remarks: transaction.approval_remarks,
          stock_records_created: stockRecords?.length || 0,
          stock_details: stockRecords?.slice(0, 10) || [], // First 10 records preview
        });
      }

      // Rejection detail
      if (transaction.rejected_by && transaction.status === 'REJECTED') {
        approvalDetails.push({
          action: 'REJECTED',
          user_id: transaction.rejected_by,
          timestamp: transaction.rejected_at || transaction.updatedAt,
          status: 'REJECTED',
          remarks: transaction.approval_remarks,
        });
      }

      return res.status(200).json({
        success: true,
        data: {
          transaction_id: id,
          transaction_number: transaction.transaction_number,
          transaction_type: transaction.transaction_type,
          current_status: transaction.status,
          transaction_date: transaction.transaction_date,
          total_items: transaction.total_items,
          vendor_name: transaction.vendor_name,
          customer_name: transaction.customer_name,
          approval_details: approvalDetails,
          approval_timeline: approvalDetails.map(detail => ({
            action: detail.action,
            timestamp: detail.timestamp,
            status: detail.status,
          })),
        },
      });
    } catch (error) {
      console.error('[InventoryTransactionController] ViewApprovalHistory error:', error);
      return res.status(500).json({
        success: false,
        message: error.message || 'Failed to fetch detailed approval history',
      });
    }
  },

  // Get GRN transactions (unapproved + created by user)
  getGRN: async (req, res) => {
    try {
      res.locals.cacheTags = [CACHE_TAG];
      const { created_by } = req.query;
      const transactions = await InventoryTransactionRepo.getAll({
        transaction_type: 'GRN',
        ...(statusFilter(req.query.status) && { status: statusFilter(req.query.status) }),
        ...(created_by && { created_by }),
      });

      return res.status(200).json({
        success: true,
        data: transactions,
      });
    } catch (error) {
      console.error('[InventoryTransactionController] GetGRN error:', error);
      return res.status(500).json({
        success: false,
        message: error.message || 'Failed to fetch GRN transactions',
      });
    }
  },

  // Get Customer Return transactions (unapproved + created by user)
  getCustomerReturns: async (req, res) => {
    try {
      res.locals.cacheTags = [CACHE_TAG];
      const { created_by } = req.query;
      const transactions = await InventoryTransactionRepo.getAll({
        transaction_type: 'CUSTOMER_RETURN',
        ...(statusFilter(req.query.status) && { status: statusFilter(req.query.status) }),
        ...(created_by && { created_by }),
      });

      return res.status(200).json({
        success: true,
        data: transactions,
      });
    } catch (error) {
      console.error('[InventoryTransactionController] GetCustomerReturns error:', error);
      return res.status(500).json({
        success: false,
        message: error.message || 'Failed to fetch customer return transactions',
      });
    }
  },

  // Get Vendor Return transactions (unapproved + created by user)
  getVendorReturns: async (req, res) => {
    try {
      res.locals.cacheTags = [CACHE_TAG];
      const { created_by } = req.query;
      const transactions = await InventoryTransactionRepo.getAll({
        transaction_type: 'VENDOR_RETURN',
        ...(statusFilter(req.query.status) && { status: statusFilter(req.query.status) }),
        ...(created_by && { created_by }),
      });

      return res.status(200).json({
        success: true,
        data: transactions,
      });
    } catch (error) {
      console.error('[InventoryTransactionController] GetVendorReturns error:', error);
      return res.status(500).json({
        success: false,
        message: error.message || 'Failed to fetch vendor return transactions',
      });
    }
  },

  // Get Wastage transactions (unapproved + created by user)
  getWastage: async (req, res) => {
    try {
      res.locals.cacheTags = [CACHE_TAG];
      const { created_by } = req.query;
      const transactions = await InventoryTransactionRepo.getAll({
        transaction_type: 'WASTAGE',
        ...(statusFilter(req.query.status) && { status: statusFilter(req.query.status) }),
        ...(created_by && { created_by }),
      });

      return res.status(200).json({
        success: true,
        data: transactions,
      });
    } catch (error) {
      console.error('[InventoryTransactionController] GetWastage error:', error);
      return res.status(500).json({
        success: false,
        message: error.message || 'Failed to fetch wastage transactions',
      });
    }
  },

  // Get Stock Adjustment transactions (unapproved + created by user)
  getAdjustments: async (req, res) => {
    try {
      res.locals.cacheTags = [CACHE_TAG];
      const { created_by } = req.query;
      const transactions = await InventoryTransactionRepo.getAll({
        transaction_type: 'ADJUSTMENT',
        ...(statusFilter(req.query.status) && { status: statusFilter(req.query.status) }),
        ...(created_by && { created_by }),
      });

      return res.status(200).json({
        success: true,
        data: transactions,
      });
    } catch (error) {
      console.error('[InventoryTransactionController] GetAdjustments error:', error);
      return res.status(500).json({
        success: false,
        message: error.message || 'Failed to fetch adjustment transactions',
      });
    }
  },
};

export default InventoryTransactionController;
