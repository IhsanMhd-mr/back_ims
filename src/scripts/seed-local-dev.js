#!/usr/bin/env node
import bcrypt from 'bcrypt';
import { Op, fn, col, where as seqWhere } from 'sequelize';
import config from '../config/env.js';
import sequelize from '../config/db.js';
import { User } from '../models/user.model.js';
import { Customer } from '../models/customer.model.js';
import { Vendor } from '../models/vendor.model.js';
import { Material } from '../models/mat.model.js';
import { Product } from '../models/product.model.js';
import { Stock, refreshCurrentValueBulk } from '../models/stock.model.js';

const ALLOWED_CATALOG_UNITS = new Set(['kg', 'g', 'l', 'ml', 'pcs', 'box', 'pack']);
const PRODUCT_SKU_REGEX = /^(PROD|PR)(\d{4,})$/;
const MATERIAL_SKU_REGEX = /^(MAT|MT)(\d{4,})$/;

function assertLocalOnly() {
  if (!config.env.isLocal || config.env.mode !== 'local') {
    throw new Error(
      `[SAFETY BLOCK] Refusing local dev seed in IMS_ENV="${config.env.mode}". Allowed ONLY in IMS_ENV="local".`,
    );
  }
  if (config.db.location !== 'local' || !['localhost', '127.0.0.1'].includes(config.db.host)) {
    throw new Error(
      `[SAFETY BLOCK] Refusing local dev seed against non-local database (${config.db.maskedTarget}).`,
    );
  }
}

function assertCatalogConventions(items, kind) {
  const skuRegex = kind === 'PRODUCT' ? PRODUCT_SKU_REGEX : MATERIAL_SKU_REGEX;
  const seenVariants = new Set();
  const seenSkuVariantNos = new Set();

  for (const item of items) {
    if (!skuRegex.test(item.sku)) {
      throw new Error(`[SEED CONVENTION ERROR] Invalid ${kind} SKU "${item.sku}" (expected ${skuRegex})`);
    }
    if (!Number.isInteger(item.variant_no) || item.variant_no < 0) {
      throw new Error(`[SEED CONVENTION ERROR] Invalid ${kind} variant_no "${item.variant_no}" on "${item.variant_id}"`);
    }
    const expectedVariantId = item.variant_no === 0 ? item.sku : `${item.sku}*${item.variant_no}`;
    if (item.variant_id !== expectedVariantId) {
      throw new Error(
        `[SEED CONVENTION ERROR] ${kind} variant_id "${item.variant_id}" does not match sku/variant_no "${expectedVariantId}"`,
      );
    }
    const skuVarKey = `${item.sku.toUpperCase()}:${item.variant_no}`;
    if (seenVariants.has(item.variant_id) || seenSkuVariantNos.has(skuVarKey)) {
      throw new Error(`[SEED CONVENTION ERROR] Duplicate ${kind} variant "${item.variant_id}" (${skuVarKey})`);
    }
    seenVariants.add(item.variant_id);
    seenSkuVariantNos.add(skuVarKey);

    if (!ALLOWED_CATALOG_UNITS.has(item.unit)) {
      throw new Error(
        `[SEED CONVENTION ERROR] Invalid ${kind} unit "${item.unit}" on ${item.variant_id} (allowed: ${[...ALLOWED_CATALOG_UNITS].join(', ')})`,
      );
    }
    if (item.name !== item.name.toUpperCase()) {
      throw new Error(`[SEED CONVENTION ERROR] ${kind} name "${item.name}" must be UPPERCASE per UI convention`);
    }
  }
}

/**
 * Part 1 — Required System & Role-Testing Bootstrap Users
 * Clearly separated from disposable catalogue and stock fixtures.
 * Deterministic & repeatable: upserts by email without duplicating accounts.
 */
export async function seedBootstrapUsers(transaction) {
  const specs = [
    {
      email: 'superadmin@ims.local',
      plainPassword: 'SuperAdmin@123',
      first_name: 'System',
      last_name: 'SuperAdmin',
      contact_number: '0770000001',
      role: 'super_admin',
    },
    {
      email: 'admin.electronics@example.com',
      plainPassword: 'admin123',
      first_name: 'Primary',
      last_name: 'Admin',
      contact_number: '0770000002',
      role: 'admin',
    },
    {
      email: 'approver.admin@ims.local',
      plainPassword: 'Admin@123',
      first_name: 'Approver',
      last_name: 'Admin',
      contact_number: '0770000003',
      role: 'admin',
    },
    {
      email: 'operator1@ims.local',
      plainPassword: 'User@123',
      first_name: 'Production',
      last_name: 'OperatorOne',
      contact_number: '0770000004',
      role: 'user',
    },
    {
      email: 'operator2@ims.local',
      plainPassword: 'User@123',
      first_name: 'Production',
      last_name: 'OperatorTwo',
      contact_number: '0770000005',
      role: 'user',
    },
  ];

  const usersByEmail = {};
  let createdCount = 0;

  for (const spec of specs) {
    let existing = await User.findOne({
      where: { email: spec.email },
      paranoid: false,
      transaction,
    });
    if (!existing) {
      const passwordHash = await bcrypt.hash(spec.plainPassword, 10);
      existing = await User.create(
        {
          email: spec.email,
          password: passwordHash,
          first_name: spec.first_name,
          last_name: spec.last_name,
          contact_number: spec.contact_number,
          role: spec.role,
          status: 'ACTIVE',
          admin_active: true,
          user_active: true,
        },
        { transaction },
      );
      createdCount += 1;
    }
    usersByEmail[spec.email] = existing;
  }

  return { usersByEmail, createdCount, totalSpecs: specs.length };
}

/**
 * Part 2 — Disposable Development Partners, Catalogue, Opening Stock & Templates
 * Follows authoritative repository conventions:
 * - Customers: CUST0001..CUST0003
 * - Vendors:   VEND0001..VEND0002
 * - Materials: MAT0001..MAT0006 (variant_id === sku) + MAT0001*1 (cloned variant)
 * - Products:  PROD0001..PROD0007 (variant_id === sku) + PROD0001*1 (cloned variant)
 * - Units:     strictly from ['kg', 'g', 'l', 'ml', 'pcs', 'box', 'pack']
 */
export async function seedDevelopmentDomainData(transaction, adminId) {
  const customerSpecs = [
    { unique_id: 'CUST0001', company_name: 'COLOMBO SPICE MART', contact_no: '0112345001', address: '12 Main St, Colombo', remarks: 'Retail buyer', status: 'ACTIVE' },
    { unique_id: 'CUST0002', company_name: 'LANKA ORGANIC GROCERS', contact_no: '0112345002', address: '48 Galle Rd, Colombo', remarks: 'Wholesale account', status: 'ACTIVE' },
    { unique_id: 'CUST0003', company_name: 'CENTRAL KITCHEN SUPPLIES', contact_no: '0112345003', address: '90 Kandy Rd, Kelaniya', remarks: 'Hospitality buyer', status: 'ACTIVE' },
  ];

  const vendorSpecs = [
    { unique_id: 'VEND0001', company_name: 'HIGHLAND HERB & SEED GROWERS', contact_no: '0812233001', address: 'Matale Plantation Zone', remarks: 'Raw spice supplier', status: 'ACTIVE' },
    { unique_id: 'VEND0002', company_name: 'CEYLON PACKAGING & GLASS CO', contact_no: '0114455002', address: 'Biyagama Industrial Zone', remarks: 'Pouches and bottles', status: 'ACTIVE' },
  ];

  const materialSpecs = [
    { sku: 'MAT0001', variant_no: 0, variant_id: 'MAT0001', name: 'WHOLE CUMIN SEED', description: 'CLEANED WHOLE CUMIN SEED FOR ROASTING', cost: 11.50, mrp: 15.00, date: '2026-11-15', quantity: 1, unit: 'kg', tags: 'SPICE,RAW', status: 'ACTIVE' },
    { sku: 'MAT0001', variant_no: 1, variant_id: 'MAT0001*1', name: 'WHOLE CUMIN SEED', description: 'PREMIUM LOT WHOLE CUMIN SEED VARIANT', cost: 12.80, mrp: 16.50, date: '2026-11-28', quantity: 1, unit: 'kg', tags: 'SPICE,RAW', status: 'ACTIVE' },
    { sku: 'MAT0002', variant_no: 0, variant_id: 'MAT0002', name: 'RAW CORIANDER SEED', description: 'SUN-DRIED WHOLE CORIANDER SEED', cost: 8.40, mrp: 11.00, date: '2026-11-16', quantity: 1, unit: 'kg', tags: 'SPICE,RAW', status: 'ACTIVE' },
    { sku: 'MAT0003', variant_no: 0, variant_id: 'MAT0003', name: 'COLD-PRESSED COCONUT OIL BULK', description: 'UNFILTERED VIRGIN COCONUT OIL BULK', cost: 14.20, mrp: 19.00, date: '2026-11-18', quantity: 1, unit: 'l', tags: 'OIL,BULK', status: 'ACTIVE' },
    { sku: 'MAT0004', variant_no: 0, variant_id: 'MAT0004', name: 'FOIL POUCH 250G', description: 'FOOD-GRADE HEAT-SEAL LAMINATED POUCH 250G', cost: 0.40, mrp: 0.75, date: '2026-11-20', quantity: 1, unit: 'pcs', tags: 'PACKAGING', status: 'ACTIVE' },
    { sku: 'MAT0005', variant_no: 0, variant_id: 'MAT0005', name: 'GLASS BOTTLE 500ML', description: 'CLEAR GLASS BOTTLE WITH TAMPER CAP 500ML', cost: 1.25, mrp: 2.00, date: '2026-11-20', quantity: 1, unit: 'pcs', tags: 'PACKAGING', status: 'ACTIVE' },
    { sku: 'MAT0006', variant_no: 0, variant_id: 'MAT0006', name: 'ORGANIC TURMERIC FINGER', description: 'CURED DRIED TURMERIC RHIZOME FOR MILLING', cost: 9.60, mrp: 13.50, date: '2026-11-22', quantity: 1, unit: 'kg', tags: 'SPICE,ORGANIC', status: 'ACTIVE' },
  ];

  const productSpecs = [
    { sku: 'PROD0001', variant_no: 0, variant_id: 'PROD0001', name: 'ROASTED CUMIN POWDER 250G', description: 'RETAIL PACK ROASTED GROUND CUMIN 250G', cost: 3.60, mrp: 6.50, date: '2026-12-01', quantity: 1, unit: 'pcs', tags: 'RETAIL,SPICE', status: 'ACTIVE' },
    { sku: 'PROD0001', variant_no: 1, variant_id: 'PROD0001*1', name: 'ROASTED CUMIN POWDER 250G', description: 'EXPORT PRICED ROASTED CUMIN 250G VARIANT', cost: 3.90, mrp: 7.00, date: '2026-12-01', quantity: 1, unit: 'pcs', tags: 'EXPORT,SPICE', status: 'ACTIVE' },
    { sku: 'PROD0002', variant_no: 0, variant_id: 'PROD0002', name: 'CORIANDER POWDER 250G', description: 'RETAIL PACK GROUND CORIANDER 250G', cost: 2.60, mrp: 5.00, date: '2026-12-01', quantity: 1, unit: 'pcs', tags: 'RETAIL,SPICE', status: 'ACTIVE' },
    { sku: 'PROD0003', variant_no: 0, variant_id: 'PROD0003', name: 'VIRGIN COCONUT OIL 500ML', description: 'FILTERED BOTTLED VIRGIN COCONUT OIL 500ML', cost: 9.50, mrp: 16.00, date: '2026-12-01', quantity: 1, unit: 'pcs', tags: 'RETAIL,OIL', status: 'ACTIVE' },
    { sku: 'PROD0004', variant_no: 0, variant_id: 'PROD0004', name: 'COCONUT PRESS CAKE', description: 'FILTERED COCONUT SOLIDS CO-PRODUCT PER KG', cost: 3.00, mrp: 5.50, date: '2026-12-01', quantity: 1, unit: 'kg', tags: 'COPRODUCT', status: 'ACTIVE' },
    { sku: 'PROD0005', variant_no: 0, variant_id: 'PROD0005', name: 'TURMERIC POWDER GRADE A', description: 'FINE MILLED ORGANIC TURMERIC POWDER', cost: 11.00, mrp: 18.00, date: '2026-12-01', quantity: 1, unit: 'kg', tags: 'ORGANIC,BULK', status: 'ACTIVE' },
    { sku: 'PROD0006', variant_no: 0, variant_id: 'PROD0006', name: 'TURMERIC COARSE HUSK', description: 'SIFTED TURMERIC BY-PRODUCT HUSK', cost: 0.00, mrp: 0.00, date: '2026-12-01', quantity: 1, unit: 'kg', tags: 'BYPRODUCT', status: 'ACTIVE' },
    { sku: 'PROD0007', variant_no: 0, variant_id: 'PROD0007', name: 'TURMERIC POWDER ECONOMY', description: 'UNPRICED BULK BLEND GRADE FOR SAME-UNIT COSTING', cost: 0.00, mrp: 0.00, date: '2026-12-01', quantity: 1, unit: 'kg', tags: 'BULK', status: 'ACTIVE' },
  ];

  assertCatalogConventions(materialSpecs, 'MATERIAL');
  assertCatalogConventions(productSpecs, 'PRODUCT');

  let customersCreated = 0;
  for (const c of customerSpecs) {
    const existing = await Customer.findOne({ where: { unique_id: c.unique_id }, paranoid: false, transaction });
    if (!existing) {
      await Customer.create({ ...c, createdBy: adminId }, { transaction });
      customersCreated += 1;
    }
  }

  let vendorsCreated = 0;
  for (const v of vendorSpecs) {
    const existing = await Vendor.findOne({ where: { unique_id: v.unique_id }, paranoid: false, transaction });
    if (!existing) {
      await Vendor.create({ ...v, createdBy: adminId }, { transaction });
      vendorsCreated += 1;
    }
  }

  const materialsByVariant = {};
  let materialsCreated = 0;
  for (const m of materialSpecs) {
    let record = await Material.findOne({ where: { variant_id: m.variant_id }, paranoid: false, transaction });
    if (!record) {
      record = await Material.create({ ...m, createdBy: adminId }, { transaction });
      materialsCreated += 1;
    }
    materialsByVariant[m.variant_id] = record;
  }

  const productsByVariant = {};
  let productsCreated = 0;
  for (const p of productSpecs) {
    let record = await Product.findOne({ where: { variant_id: p.variant_id }, paranoid: false, transaction });
    if (!record) {
      record = await Product.create({ ...p, createdBy: adminId }, { transaction });
      productsCreated += 1;
    }
    productsByVariant[p.variant_id] = record;
  }

  const openingBatchSpecs = [
    { item_type: 'MATERIAL', variant_id: 'MAT0001', batch_number: 'OPEN-20261115-MAT0001', date: '2026-11-15', qty: 25, cost: 11.4500, source: 'PURCHASE', description: 'Opening FIFO receipt lot 1' },
    { item_type: 'MATERIAL', variant_id: 'MAT0001', batch_number: 'OPEN-20261125-MAT0001', date: '2026-11-25', qty: 35, cost: 12.3333, source: 'PURCHASE', description: 'Opening FIFO receipt lot 2' },
    { item_type: 'MATERIAL', variant_id: 'MAT0001*1', batch_number: 'OPEN-20261128-MAT0001V1', date: '2026-11-28', qty: 15, cost: 12.8000, source: 'PURCHASE', description: 'Opening variant receipt lot' },
    { item_type: 'MATERIAL', variant_id: 'MAT0002', batch_number: 'OPEN-20261116-MAT0002', date: '2026-11-16', qty: 20, cost: 8.2000, source: 'PURCHASE', description: 'Opening FIFO receipt lot 1' },
    { item_type: 'MATERIAL', variant_id: 'MAT0002', batch_number: 'OPEN-20261126-MAT0002', date: '2026-11-26', qty: 30, cost: 8.6500, source: 'PURCHASE', description: 'Opening FIFO receipt lot 2' },
    { item_type: 'MATERIAL', variant_id: 'MAT0003', batch_number: 'OPEN-20261118-MAT0003', date: '2026-11-18', qty: 30, cost: 13.8000, source: 'PURCHASE', description: 'Opening FIFO receipt lot 1' },
    { item_type: 'MATERIAL', variant_id: 'MAT0003', batch_number: 'OPEN-20261129-MAT0003', date: '2026-11-29', qty: 40, cost: 14.5500, source: 'PURCHASE', description: 'Opening FIFO receipt lot 2' },
    { item_type: 'MATERIAL', variant_id: 'MAT0004', batch_number: 'OPEN-20261120-MAT0004', date: '2026-11-20', qty: 300, cost: 0.4000, source: 'PURCHASE', description: 'Opening pouch packaging stock' },
    { item_type: 'MATERIAL', variant_id: 'MAT0005', batch_number: 'OPEN-20261120-MAT0005', date: '2026-11-20', qty: 150, cost: 1.2500, source: 'PURCHASE', description: 'Opening glass bottle stock' },
    { item_type: 'MATERIAL', variant_id: 'MAT0006', batch_number: 'OPEN-20261122-MAT0006', date: '2026-11-22', qty: 4, cost: 9.8500, source: 'PURCHASE', description: 'Low-balance turmeric stock for negative-stock tests' },
    { item_type: 'PRODUCT', variant_id: 'PROD0001', batch_number: 'OPEN-20261201-PROD0001', date: '2026-12-01', qty: 40, cost: 3.6000, source: 'OPENING_STOCK', description: 'Opening finished cumin packs' },
    { item_type: 'PRODUCT', variant_id: 'PROD0003', batch_number: 'OPEN-20261201-PROD0003', date: '2026-12-01', qty: 24, cost: 9.5000, source: 'OPENING_STOCK', description: 'Opening finished coconut oil bottles' },
  ];

  const touchedStockItems = [];
  let stockRecordsCreated = 0;

  for (const b of openingBatchSpecs) {
    const cat = b.item_type === 'MATERIAL' ? materialsByVariant[b.variant_id] : productsByVariant[b.variant_id];
    if (!cat) {
      throw new Error(`[SEED ERROR] Missing catalog item for ${b.item_type} ${b.variant_id}`);
    }
    let stockRow = await Stock.findOne({
      where: {
        item_type: b.item_type,
        fk_id: cat.id,
        batch_number: b.batch_number,
        movement_type: 'IN',
      },
      paranoid: false,
      transaction,
    });
    if (!stockRow) {
      stockRow = await Stock.create(
        {
          item_type: b.item_type,
          fk_id: cat.id,
          sku: cat.sku,
          variant_id: cat.variant_id,
          item_name: cat.name,
          batch_number: b.batch_number,
          description: b.description,
          cost: b.cost,
          date: b.date,
          qty: b.qty,
          unit: cat.unit,
          movement_type: 'IN',
          source: b.source,
          status: 'ACTIVE',
          createdBy: adminId,
        },
        { transaction },
      );
      stockRecordsCreated += 1;
    }
    touchedStockItems.push(stockRow);
  }

  await refreshCurrentValueBulk(touchedStockItems, { transaction });

  // Seed active conversion templates only if conversion_templates exists (optional-module safe)
  const [[tplTable]] = await sequelize.query(
    `SELECT to_regclass('public.conversion_templates') AS reg`,
    { transaction },
  );

  let templatesCreated = 0;
  if (tplTable?.reg) {
    const { ConversionTemplate } = await import('../models/conversion-template.model.js');
    const templateSpecs = [
      {
        template_name: 'Roast & Pack Cumin 250g (Batch of 20)',
        description: 'Roast 5.2 kg WHOLE CUMIN SEED and seal into 20 pcs ROASTED CUMIN POWDER 250G pouches',
        template_data: {
          inputs: [
            {
              fk_id: materialsByVariant['MAT0001'].id,
              sku: 'MAT0001',
              variant_id: 'MAT0001',
              item_type: 'MATERIAL',
              item_name: 'WHOLE CUMIN SEED',
              qty: 5.2,
              unit: 'kg',
              reference_cost: 11.50,
              reference_mrp: 15.00,
            },
            {
              fk_id: materialsByVariant['MAT0004'].id,
              sku: 'MAT0004',
              variant_id: 'MAT0004',
              item_type: 'MATERIAL',
              item_name: 'FOIL POUCH 250G',
              qty: 20,
              unit: 'pcs',
              reference_cost: 0.40,
              reference_mrp: 0.75,
            },
          ],
          outputs: [
            {
              fk_id: productsByVariant['PROD0001'].id,
              sku: 'PROD0001',
              variant_id: 'PROD0001',
              item_type: 'PRODUCT',
              item_name: 'ROASTED CUMIN POWDER 250G',
              qty: 20,
              unit: 'pcs',
              reference_cost: 3.60,
              reference_mrp: 6.50,
            },
          ],
        },
      },
      {
        template_name: 'Bottle Virgin Coconut Oil 500ml + Press Cake',
        description: 'Filter 10 l COLD-PRESSED COCONUT OIL BULK into 18 pcs VIRGIN COCONUT OIL 500ML + 2 kg COCONUT PRESS CAKE',
        template_data: {
          inputs: [
            {
              fk_id: materialsByVariant['MAT0003'].id,
              sku: 'MAT0003',
              variant_id: 'MAT0003',
              item_type: 'MATERIAL',
              item_name: 'COLD-PRESSED COCONUT OIL BULK',
              qty: 10,
              unit: 'l',
              reference_cost: 14.20,
              reference_mrp: 19.00,
            },
            {
              fk_id: materialsByVariant['MAT0005'].id,
              sku: 'MAT0005',
              variant_id: 'MAT0005',
              item_type: 'MATERIAL',
              item_name: 'GLASS BOTTLE 500ML',
              qty: 18,
              unit: 'pcs',
              reference_cost: 1.25,
              reference_mrp: 2.00,
            },
          ],
          outputs: [
            {
              fk_id: productsByVariant['PROD0003'].id,
              sku: 'PROD0003',
              variant_id: 'PROD0003',
              item_type: 'PRODUCT',
              item_name: 'VIRGIN COCONUT OIL 500ML',
              qty: 18,
              unit: 'pcs',
              reference_cost: 9.50,
              reference_mrp: 16.00,
            },
            {
              fk_id: productsByVariant['PROD0004'].id,
              sku: 'PROD0004',
              variant_id: 'PROD0004',
              item_type: 'PRODUCT',
              item_name: 'COCONUT PRESS CAKE',
              qty: 2,
              unit: 'kg',
              reference_cost: 3.00,
              reference_mrp: 5.50,
            },
          ],
        },
      },
      {
        template_name: 'Mill Organic Turmeric (Explicit 85/15 Cost Share)',
        description: 'Mill 10 kg ORGANIC TURMERIC FINGER into 8.5 kg GRADE A POWDER (85%) + 1.2 kg COARSE HUSK (15%)',
        template_data: {
          inputs: [
            {
              fk_id: materialsByVariant['MAT0006'].id,
              sku: 'MAT0006',
              variant_id: 'MAT0006',
              item_type: 'MATERIAL',
              item_name: 'ORGANIC TURMERIC FINGER',
              qty: 10,
              unit: 'kg',
              reference_cost: 9.60,
              reference_mrp: 13.50,
            },
          ],
          outputs: [
            {
              fk_id: productsByVariant['PROD0005'].id,
              sku: 'PROD0005',
              variant_id: 'PROD0005',
              item_type: 'PRODUCT',
              item_name: 'TURMERIC POWDER GRADE A',
              qty: 8.5,
              unit: 'kg',
              cost_share_percent: 85,
              reference_cost: 11.00,
              reference_mrp: 18.00,
            },
            {
              fk_id: productsByVariant['PROD0006'].id,
              sku: 'PROD0006',
              variant_id: 'PROD0006',
              item_type: 'PRODUCT',
              item_name: 'TURMERIC COARSE HUSK',
              qty: 1.2,
              unit: 'kg',
              cost_share_percent: 15,
              reference_cost: 0.00,
              reference_mrp: 0.00,
            },
          ],
        },
      },
    ];

    for (const tpl of templateSpecs) {
      const existingTpl = await ConversionTemplate.findOne({
        where: seqWhere(fn('LOWER', col('template_name')), tpl.template_name.toLowerCase()),
        transaction,
      });
      if (!existingTpl) {
        await ConversionTemplate.create(
          {
            ...tpl,
            status: 'ACTIVE',
            created_by: adminId,
          },
          { transaction },
        );
        templatesCreated += 1;
      }
    }
  }

  return {
    customersCreated,
    vendorsCreated,
    materialsCreated,
    productsCreated,
    stockRecordsCreated,
    templatesCreated,
  };
}

export async function runLocalDevSeed({ usersOnly = false } = {}) {
  assertLocalOnly();
  await sequelize.authenticate();

  return sequelize.transaction(async (transaction) => {
    const usersResult = await seedBootstrapUsers(transaction);
    const primaryAdmin = usersResult.usersByEmail['admin.electronics@example.com'];

    let domainResult = null;
    if (!usersOnly) {
      domainResult = await seedDevelopmentDomainData(transaction, primaryAdmin.id);
    }

    const [driftRows] = await sequelize.query(
      `
      SELECT COALESCE(scv.item_type, sr.item_type) AS item_type,
             COALESCE(scv.fk_id, sr.fk_id) AS fk_id,
             COALESCE(scv.current_quantity, 0)::numeric(18,4) AS cached_qty,
             COALESCE(sr.ledger_qty, 0)::numeric(18,4) AS ledger_qty
      FROM stock_current_values scv
      FULL OUTER JOIN (
        SELECT item_type, fk_id,
               SUM(CASE WHEN movement_type = 'IN' THEN qty ELSE -qty END) AS ledger_qty
        FROM stock_records
        WHERE status = 'ACTIVE' AND "deletedAt" IS NULL
        GROUP BY item_type, fk_id
      ) sr ON sr.item_type = scv.item_type AND sr.fk_id = scv.fk_id
      WHERE COALESCE(scv.current_quantity, 0)::numeric(18,4) != COALESCE(sr.ledger_qty, 0)::numeric(18,4)
      `,
      { transaction },
    );
    if (driftRows.length > 0) {
      throw new Error(`[SEED DRIFT ABORT] Ledger vs cache drift detected: ${JSON.stringify(driftRows)}`);
    }

    return {
      usersCreated: usersResult.createdCount,
      bootstrapUsersTotal: usersResult.totalSpecs,
      domain: domainResult,
      ledgerCacheDriftRows: driftRows.length,
    };
  });
}

const isMainModule =
  process.argv[1] &&
  import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').pop());

if (isMainModule) {
  const usersOnly = process.argv.includes('--users-only');
  runLocalDevSeed({ usersOnly })
    .then(async (summary) => {
      console.log(JSON.stringify(summary, null, 2));
      await sequelize.close();
    })
    .catch(async (err) => {
      console.error('[SEED FAILED]', err.message);
      await sequelize.close().catch(() => {});
      process.exit(1);
    });
}
