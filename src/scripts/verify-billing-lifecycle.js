import assert from 'node:assert/strict';
import sequelize from '../config/db.js';
import '../models/associations.js';
import { Product } from '../models/product.model.js';
import { Stock } from '../models/stock.model.js';
import { Bill } from '../models/bill.model.js';
import { ItemSale } from '../models/item-sale.model.js';
import { BillAllocation } from '../models/bill-allocation.model.js';
import { IdempotencyKey } from '../models/idempotency-key.model.js';
import BillLifecycleService from '../services/billLifecycle.service.js';
import { lockAndValidateProductMovements } from '../services/productInventory.service.js';

const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
let product;
const bills = [];

async function cleanup() {
  for (const bill of bills) {
    await Stock.destroy({ where: { bill_id: bill.id }, force: true });
    await BillAllocation.destroy({ where: { bill_id: bill.id }, force: true });
    await ItemSale.destroy({ where: { bill_id: bill.id }, force: true });
    await IdempotencyKey.destroy({ where: { bill_id: bill.id }, force: true });
    await Bill.destroy({ where: { id: bill.id }, force: true });
  }
  if (product) {
    await Stock.destroy({ where: { item_type: 'PRODUCT', fk_id: product.id }, force: true });
    await Product.destroy({ where: { id: product.id }, force: true });
  }
}

try {
  await sequelize.authenticate();
  product = await Product.create({
    sku: `VERIFY-${suffix}`,
    variant_id: `VERIFY-${suffix}`,
    name: 'Billing lifecycle verification product',
    cost: 10,
    mrp: 20,
    quantity: 0,
    unit: 'each',
    status: 'ACTIVE',
  });
  await Stock.create({
    item_type: 'PRODUCT', fk_id: product.id, sku: product.sku, variant_id: product.variant_id,
    item_name: product.name, qty: 10, unit: 'each', cost: 10, date: new Date().toISOString().slice(0, 10),
    movement_type: 'IN', source: 'OPENING_STOCK', status: 'ACTIVE',
  });

  const created = await BillLifecycleService.create({
    body: { customer_name: 'Lifecycle verification', products: [{ product_id: product.variant_id, quantity: 4, unit_price: 20 }] },
    idempotencyKey: `verify-${suffix}`,
  });
  let bill = created.bill;
  bills.push(bill);
  assert.equal(bill.status, 'PENDING');
  assert.equal(await BillAllocation.count({ where: { bill_id: bill.id, status: 'ACTIVE' } }), 1);
  assert.equal(await Stock.count({ where: { bill_id: bill.id, source: 'SALES' } }), 0);

  const line = bill.items[0];
  bill = await BillLifecycleService.edit({
    billId: bill.id,
    body: { discount_percent: 0, itemsToUpdate: [{ id: line.id, product_id: product.id, quantity: 7, unit_price: 20, discount_percent: 0 }], itemsToCreate: [], itemsToDelete: [] },
  });
  assert.equal(Number(bill.items[0].quantity), 7);
  assert.equal(await BillAllocation.count({ where: { bill_id: bill.id, status: 'ACTIVE' } }), 1);
  assert.equal(await BillAllocation.count({ where: { bill_id: bill.id, status: 'RELEASED' } }), 1);

  let allocatedStockProtected = false;
  try {
    await sequelize.transaction((transaction) => lockAndValidateProductMovements([
      { item_type: 'PRODUCT', fk_id: product.id, qty: 4, movement_type: 'OUT' },
    ], transaction));
  } catch (error) {
    allocatedStockProtected = error.code === 'INSUFFICIENT_AVAILABLE_STOCK';
  }
  assert.equal(allocatedStockProtected, true, 'normal outgoing product stock must not consume pending bill allocations');

  await BillLifecycleService.release({ billId: bill.id, targetStatus: 'CANCELLED' });
  assert.equal(await BillAllocation.count({ where: { bill_id: bill.id, status: 'ACTIVE' } }), 0);
  assert.equal(await BillAllocation.count({ where: { bill_id: bill.id, status: 'RELEASED' } }), 2);

  const competing = await Promise.allSettled(Array.from({ length: 5 }, (_, index) => BillLifecycleService.create({
    body: { customer_name: `Concurrent ${index}`, products: [{ product_id: product.variant_id, quantity: 3, unit_price: 20 }] },
    idempotencyKey: `concurrent-${suffix}-${index}`,
  })));
  const successfulCreates = competing.filter((result) => result.status === 'fulfilled').map((result) => result.value.bill);
  assert.equal(successfulCreates.length, 3, 'only three allocations of qty 3 may succeed from owned qty 10');
  successfulCreates.forEach((createdBill) => bills.push(createdBill));
  await Promise.all(successfulCreates.map((createdBill) => BillLifecycleService.release({ billId: createdBill.id, targetStatus: 'CANCELLED' })));

  const duplicatePayload = { customer_name: 'Idempotency verification', products: [{ product_id: product.variant_id, quantity: 1, unit_price: 20 }] };
  const duplicateKey = `duplicate-${suffix}`;
  const duplicateResults = await Promise.all([
    BillLifecycleService.create({ body: duplicatePayload, idempotencyKey: duplicateKey }),
    BillLifecycleService.create({ body: duplicatePayload, idempotencyKey: duplicateKey }),
  ]);
  assert.equal(duplicateResults[0].bill.id, duplicateResults[1].bill.id, 'same idempotency key must create one logical bill');
  bills.push(duplicateResults[0].bill);
  await BillLifecycleService.release({ billId: duplicateResults[0].bill.id, targetStatus: 'CANCELLED' });

  const finalized = await BillLifecycleService.create({
    body: { customer_name: 'Lifecycle verification', products: [{ product_id: product.variant_id, quantity: 4, unit_price: 20 }] },
    idempotencyKey: `approve-${suffix}`,
  });
  bill = finalized.bill;
  bills.push(bill);

  const completed = await BillLifecycleService.approve({ billId: bill.id });
  assert.equal(completed.bill.status, 'COMPLETED');
  assert.equal(await BillAllocation.count({ where: { bill_id: bill.id, status: 'CONSUMED' } }), 1);
  assert.equal(await Stock.count({ where: { bill_id: bill.id, source: 'SALES', movement_type: 'OUT', sales_effect: 'ORIGINAL' } }), 1);

  let secondApprovalRejected = false;
  try { await BillLifecycleService.approve({ billId: bill.id }); } catch (error) { secondApprovalRejected = error.code === 'BILL_NOT_PENDING'; }
  assert.equal(secondApprovalRejected, true);

  const terminalRace = await BillLifecycleService.create({
    body: { customer_name: 'Terminal race verification', products: [{ product_id: product.variant_id, quantity: 1, unit_price: 20 }] },
    idempotencyKey: `terminal-race-${suffix}`,
  });
  bills.push(terminalRace.bill);
  const terminalResults = await Promise.allSettled([
    BillLifecycleService.approve({ billId: terminalRace.bill.id }),
    BillLifecycleService.release({ billId: terminalRace.bill.id, targetStatus: 'CANCELLED' }),
  ]);
  assert.equal(terminalResults.filter((result) => result.status === 'fulfilled').length, 1, 'approve and cancel must have one winner');
  const terminalBill = await Bill.findByPk(terminalRace.bill.id);
  const terminalSales = await Stock.count({ where: { bill_id: terminalRace.bill.id, source: 'SALES', movement_type: 'OUT' } });
  assert.equal(terminalSales, terminalBill.status === 'COMPLETED' ? 1 : 0, 'terminal state and sales effects must agree');
  console.log('Billing lifecycle verification passed');
} finally {
  await cleanup();
  await sequelize.close();
}
