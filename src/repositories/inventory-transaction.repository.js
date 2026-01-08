import { InventoryTransactionHistory } from '../models/inventory-transaction.model.js';
import sequelize from '../config/db.js';
import { Op } from 'sequelize';

const InventoryTransactionRepo = {
  // Create a new inventory transaction (DRAFT status)
  async create(data) {
    try {
      console.log('[InventoryTransactionRepo] ---------->>> :', data);
      const transaction = await InventoryTransactionHistory.create(data);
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

      const transactions = await InventoryTransactionHistory.findAll({
        where,
        order: [['createdAt', 'DESC']],
      });
      return transactions;
    } catch (error) {
      console.error('[InventoryTransactionRepo] GetAll error:', error);
      throw error;
    }
  },

  // Get pending transactions (DRAFT status)
  async getPending() {
    try {
      // Include transactions that are DRAFT or have a pending_action awaiting approval
      const transactions = await InventoryTransactionHistory.findAll({
        where: {
          [Op.or]: [
            { status: 'DRAFT' },
            { pending_action: { [Op.ne]: null } },
          ],
        },
        order: [['createdAt', 'DESC']],
      });
      return transactions;
    } catch (error) {
      console.error('[InventoryTransactionRepo] GetPending error:', error);
      throw error;
    }
  },

  // Set a pending action on a transaction (EDIT or DELETE)
  async setPendingAction(id, actionObj) {
    try {
      const update = { pending_action: actionObj };
      const transaction = await InventoryTransactionHistory.update(update, {
        where: { id },
        returning: true,
      });
      return transaction;
    } catch (error) {
      console.error('[InventoryTransactionRepo] SetPendingAction error:', error);
      throw error;
    }
  },

  // Apply a pending action (approve)
  async applyPendingAction(id, approverId = null) {
    try {
      const existing = await InventoryTransactionHistory.findByPk(id, { paranoid: false });
      if (!existing || !existing.pending_action) return null;

      const pending = existing.pending_action;
      const history = Array.isArray(existing.change_history) ? existing.change_history.slice() : [];

      if (pending.action === 'EDIT') {
        const before = existing.toJSON();
        const after = Object.assign({}, before, pending.payload || {});

        // Apply update
        await InventoryTransactionHistory.update(after, { where: { id } });

        history.push({
          action: 'EDIT_APPROVED',
          user_id: pending.user_id || null,
          approved_by: approverId || null,
          timestamp: new Date(),
          details: { before, after },
        });
        await InventoryTransactionHistory.update({ change_history: history, pending_action: null, updated_by: pending.user_id || null }, { where: { id } });
        return { before, after };
      }

      if (pending.action === 'DELETE') {
        history.push({
          action: 'DELETE_APPROVED',
          user_id: pending.user_id || null,
          approved_by: approverId || null,
          timestamp: new Date(),
          details: { note: 'Delete approved' },
        });

        // Update deleted_by and change_history then soft-delete
        await InventoryTransactionHistory.update({ deleted_by: approverId || null, change_history: history }, { where: { id } });
        await InventoryTransactionHistory.destroy({ where: { id } });
        return { deleted: true };
      }

      return null;
    } catch (error) {
      console.error('[InventoryTransactionRepo] ApplyPendingAction error:', error);
      throw error;
    }
  },

  // Reject a pending action (leave record unchanged but clear pending_action and record rejection)
  async rejectPendingAction(id, approverId = null, remarks = null) {
    try {
      const existing = await InventoryTransactionHistory.findByPk(id, { paranoid: false });
      if (!existing || !existing.pending_action) return null;

      const pending = existing.pending_action;
      const history = Array.isArray(existing.change_history) ? existing.change_history.slice() : [];
      history.push({
        action: `${pending.action}_REJECTED`,
        user_id: pending.user_id || null,
        rejected_by: approverId || null,
        timestamp: new Date(),
        details: { remarks: remarks || null },
      });

      await InventoryTransactionHistory.update({ change_history: history, pending_action: null }, { where: { id } });
      return { rejected: true };
    } catch (error) {
      console.error('[InventoryTransactionRepo] RejectPendingAction error:', error);
      throw error;
    }
  },

  // Update transaction status
  async updateStatus(id, status, approverData = {}) {
    try {
      const updates = { status };
      if (status === 'APPROVED') {
        updates.approved_by = approverData.user_id;
        updates.approval_remarks = approverData.remarks;
      } else if (status === 'REJECTED') {
        updates.rejected_by = approverData.user_id;
        updates.approval_remarks = approverData.remarks;
      }

      // Append to change_history about status change
      const existing = await InventoryTransactionHistory.findByPk(id);
      const history = Array.isArray(existing?.change_history) ? existing.change_history.slice() : [];
      history.push({
        action: status === 'APPROVED' ? 'APPROVED' : 'REJECTED',
        user_id: approverData.user_id || null,
        timestamp: new Date(),
        details: { remarks: approverData.remarks || null },
      });

      updates.change_history = history;

      const transaction = await InventoryTransactionHistory.update(updates, {
        where: { id },
        returning: true,
      });
      return transaction;
    } catch (error) {
      console.error('[InventoryTransactionRepo] UpdateStatus error:', error);
      throw error;
    }
  },

  // Update transaction; optional editor param to record change_history
  async update(id, data, editor = null) {
    try {
      const existing = await InventoryTransactionHistory.findByPk(id);
      const history = Array.isArray(existing?.change_history) ? existing.change_history.slice() : [];

      if (editor) {
        history.push({
          action: 'EDIT',
          user_id: editor,
          timestamp: new Date(),
          details: { before: existing, after: data },
        });
        data.change_history = history;
        data.updated_by = editor;
      }

      const transaction = await InventoryTransactionHistory.update(data, {
        where: { id },
        returning: true,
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

  // Soft delete (paranoid) and record deleted_by + change_history entry
  async softDelete(id, deletedBy) {
    try {
      const existing = await InventoryTransactionHistory.findByPk(id);
      const history = Array.isArray(existing?.change_history) ? existing.change_history.slice() : [];
      history.push({
        action: 'DELETE',
        user_id: deletedBy || null,
        timestamp: new Date(),
        details: { note: 'Soft deleted' },
      });

      // Update record to set deleted_by and append history, then soft-delete
      await InventoryTransactionHistory.update({ deleted_by: deletedBy, change_history: history }, {
        where: { id },
      });

      const result = await InventoryTransactionHistory.destroy({
        where: { id },
      });
      return result;
    } catch (error) {
      console.error('[InventoryTransactionRepo] SoftDelete error:', error);
      throw error;
    }
  },
};

export default InventoryTransactionRepo;
