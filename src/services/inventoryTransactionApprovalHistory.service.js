import InventoryTransactionRepo from '../repositories/inventory-transaction.repository.js';

const toPlain = (value) => (value?.toJSON ? value.toJSON() : value);

/**
 * Read-only approval-history application service.
 *
 * Approval remains the only flow that mutates an inventory transaction. This
 * service derives a view from the existing transaction and ledger lineage; it
 * never inserts, updates, or deletes a record.
 */
const InventoryTransactionApprovalHistoryService = {
  async get(transactionId, { detailed = false } = {}) {
    const transaction = await InventoryTransactionRepo.getById(transactionId);
    if (!transaction) return null;

    const stockRecords = await InventoryTransactionRepo.getStockRecordsForTransaction(transaction);
    const document = toPlain(transaction);
    const events = [];

    // created_at is authoritative even in the current unauthenticated MVP;
    // created_by may be null until server-authenticated audit identity exists.
    events.push({
      action: 'CREATED',
      user_id: document.created_by || null,
      timestamp: document.createdAt,
      status: 'DRAFT',
      remarks: 'Transaction created in DRAFT status',
      type: document.transaction_type,
      total_items: document.total_items,
    });

    if (document.status === 'APPROVED') {
      events.push({
        action: 'APPROVED',
        user_id: document.approved_by || null,
        timestamp: document.approved_at || document.updatedAt,
        status: 'APPROVED',
        remarks: document.approval_remarks || null,
        stock_records_count: stockRecords.length,
        ...(detailed ? { stock_details: stockRecords.slice(0, 10).map(toPlain) } : {}),
      });
    }

    if (document.status === 'REJECTED') {
      events.push({
        action: 'REJECTED',
        user_id: document.rejected_by || null,
        timestamp: document.rejected_at || document.updatedAt,
        status: 'REJECTED',
        remarks: document.approval_remarks || null,
      });
    }

    return {
      transaction_id: document.id,
      transaction_number: document.transaction_number,
      transaction_type: document.transaction_type,
      current_status: document.status,
      transaction_date: document.transaction_date,
      total_items: document.total_items,
      vendor_name: document.vendor_name,
      customer_name: document.customer_name,
      created_by: document.created_by || null,
      created_at: document.createdAt,
      approved_by: document.approved_by || null,
      approved_at: document.approved_at || null,
      rejected_by: document.rejected_by || null,
      rejected_at: document.rejected_at || null,
      approval_remarks: document.approval_remarks || null,
      transaction_lines: document.transaction_lines || [],
      approval_history: events,
      ...(detailed ? {
        approval_details: events,
        approval_timeline: events.map(({ action, timestamp, status }) => ({ action, timestamp, status })),
      } : {}),
    };
  },
};

export default InventoryTransactionApprovalHistoryService;
