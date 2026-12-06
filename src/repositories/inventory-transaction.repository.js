import { Op } from 'sequelize';
import { InventoryTransactionHistory } from '../models/inventory-transaction.model.js';
import { Stock } from '../models/stock.model.js';
import sequelize from '../config/db.js';

const InventoryTransactionRepo = {
  // Create a new inventory transaction (DRAFT status)
  async create(data, options = {}) {
    try {
      console.log('[InventoryTransactionRepo] ---------->>> :', data);
      const transaction = await InventoryTransactionHistory.create(data, options);
      return transaction;
    } catch (error) {
      console.error('[InventoryTransactionRepo] Create error:', error);
      throw error;
    }
  },

  // Get transaction by ID
  async getById(id, options = {}) {
    try {
      const transaction = await InventoryTransactionHistory.findByPk(id, options);
      return transaction;
    } catch (error) {
      console.error('[InventoryTransactionRepo] GetById error:', error);
      throw error;
    }
  },

  // Approval-history lineage is read from the durable transaction foreign key.
  // The batch-number lookup exists only for legacy documents created before
  // transaction-to-ledger lineage was introduced.
  async getStockRecordsForTransaction(transactionRecord, options = {}) {
    const linked = await Stock.findAll({
      where: { inventory_transaction_id: transactionRecord.id },
      order: [['id', 'ASC']],
      ...options,
    });
    if (linked.length) return linked;
    return Stock.findAll({
      where: { batch_number: transactionRecord.transaction_number },
      order: [['id', 'ASC']],
      ...options,
    });
  },

  // Get transaction by number
  async getByNumber(transactionNumber) {
    try {
      const transaction = await InventoryTransactionHistory.findOne({
        where: { transaction_number: transactionNumber },
      });
      return transaction;
    } catch (error) {
      console.error('[InventoryTransactionRepo] GetByNumber error:', error);
      throw error;
    }
  },

  // Get all transactions with optional filters
  async getAll(filters = {}) {
    try {
      const where = {};
      if (filters.transaction_type) where.transaction_type = filters.transaction_type;
      if (filters.status) where.status = filters.status;
      if (filters.created_by) where.created_by = filters.created_by;
      if (filters.search) where.transaction_number = { [Op.iLike]: `%${filters.search}%` };
      if (filters.date_from || filters.date_to) {
        where.transaction_date = {};
        if (filters.date_from) where.transaction_date[Op.gte] = filters.date_from;
        if (filters.date_to) where.transaction_date[Op.lte] = `${filters.date_to}T23:59:59.999Z`;
      }
      const page = Math.max(1, Number(filters.page) || 1);
      const limit = Math.min(100, Math.max(1, Number(filters.limit) || 25));
      const result = await InventoryTransactionHistory.findAndCountAll({
        where,
        order: [['createdAt', 'DESC']],
        limit,
        offset: (page - 1) * limit,
      });
      return { rows: result.rows, total: result.count, page, limit };
    } catch (error) {
      console.error('[InventoryTransactionRepo] GetAll error:', error);
      throw error;
    }
  },

  // Get pending transactions (DRAFT status), with optional filters.
  // Extension point: adding a new advanced-filter field (e.g. `location`, once
  // that column exists) is one more `if (filters.x) where.x = ...` line here —
  // the controller/frontend already forward the whole filters object through.
  async getPending(filters = {}) {
    try {
      const where = { status: 'DRAFT' };
      if (filters.search) {
        where.transaction_number = { [Op.iLike]: `%${filters.search}%` };
      }
      if (filters.created_by) where.created_by = filters.created_by;

      const transactions = await InventoryTransactionHistory.findAll({
        where,
        order: [['createdAt', 'DESC']],
      });
      return transactions;
    } catch (error) {
      console.error('[InventoryTransactionRepo] GetPending error:', error);
      throw error;
    }
  },

  // Update transaction status
  async updateStatus(id, status, approverData = {}, options = {}) {
    try {
      const updates = { status };
      if (status === 'APPROVED') {
        updates.approved_by = approverData.user_id;
        updates.approval_remarks = approverData.remarks;
        updates.approved_at = new Date();
      } else if (status === 'REJECTED') {
        updates.rejected_by = approverData.user_id;
        updates.approval_remarks = approverData.remarks;
        updates.rejected_at = new Date();
      }

      const transaction = await InventoryTransactionHistory.update(updates, {
        where: { id },
        returning: true,
        ...options,
      });
      return transaction;
    } catch (error) {
      console.error('[InventoryTransactionRepo] UpdateStatus error:', error);
      throw error;
    }
  },

  // Update transaction
  async update(id, data, options = {}) {
    try {
      const transaction = await InventoryTransactionHistory.update(data, {
        where: { id },
        returning: true,
        ...options,
      });
      return transaction;
    } catch (error) {
      console.error('[InventoryTransactionRepo] Update error:', error);
      throw error;
    }
  },

  // Delete transaction (hard delete)
  async delete(id) {
    try {
      const result = await InventoryTransactionHistory.destroy({
        where: { id },
        force: true,
      });
      return result;
    } catch (error) {
      console.error('[InventoryTransactionRepo] Delete error:', error);
      throw error;
    }
  },

  // Soft delete (paranoid)
  async softDelete(id, deletedBy) {
    try {
      const transaction = await InventoryTransactionHistory.destroy({
        where: { id },
      });
      return transaction;
    } catch (error) {
      console.error('[InventoryTransactionRepo] SoftDelete error:', error);
      throw error;
    }
  },
};

export default InventoryTransactionRepo;
