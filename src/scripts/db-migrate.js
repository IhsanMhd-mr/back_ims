#!/usr/bin/env node
import config, { assertValidBackendConfig } from '../config/env.js';
import sequelize from '../config/db.js';
import '../models/idempotency-key.model.js';
import applicationModules from '../modules/index.js';
import { resolveModuleOrder, parseDisabledModules } from '../core/moduleRegistry.js';

export const MIGRATIONS = [
  {
    version: '20260101_001_core_models',
    name: 'Ensure core and active module tables exist (non-destructive sync)',
    async up(db) {
      const { ordered } = resolveModuleOrder(applicationModules, parseDisabledModules());
      const services = new Map();
      const ctx = {
        sequelize: db,
        getService: (name) => services.get(String(name).toLowerCase()) || null,
      };
      for (const mod of ordered) {
        if (typeof mod.initialize === 'function') {
          const api = await mod.initialize(ctx);
          services.set(mod.name.toLowerCase(), api || {});
        }
      }
      await db.sync({ force: false });
    },
  },
  {
    version: '20260823_002_billing_and_stock_lineage',
    name: 'Ensure billing lifecycle, source_batch_id, and partial unique ledger indexes',
    async up(db) {
      await db.query(`
        ALTER TABLE stock_records
          ADD COLUMN IF NOT EXISTS source_batch_id INTEGER NULL,
          ADD COLUMN IF NOT EXISTS item_sale_id INTEGER NULL,
          ADD COLUMN IF NOT EXISTS inventory_transaction_id INTEGER NULL,
          ADD COLUMN IF NOT EXISTS inventory_transaction_line_id INTEGER NULL,
          ADD COLUMN IF NOT EXISTS reversal_of_stock_id INTEGER NULL,
          ADD COLUMN IF NOT EXISTS entry_kind VARCHAR(32) DEFAULT 'ORIGINAL';
      `);
      await db.query(`
        ALTER TABLE item_sales
          ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ NULL;
      `);
      await db.query(`
        CREATE UNIQUE INDEX IF NOT EXISTS uq_stock_original_sale_line
          ON stock_records (item_sale_id)
          WHERE item_sale_id IS NOT NULL
            AND source = 'SALES'
            AND movement_type = 'OUT'
            AND COALESCE(entry_kind, 'ORIGINAL') = 'ORIGINAL';
      `);
      await db.query(`
        CREATE UNIQUE INDEX IF NOT EXISTS uq_stock_original_inventory_transaction_line
          ON stock_records (inventory_transaction_line_id)
          WHERE inventory_transaction_line_id IS NOT NULL
            AND COALESCE(entry_kind, 'ORIGINAL') = 'ORIGINAL';
      `);
    },
  },
  {
    version: '20261204_003_modular_negative_stock_and_idempotency',
    name: 'Ensure stock_batch_allocations, generic idempotency columns, and production_metadata',
    async up(db) {
      await db.query(`
        CREATE TABLE IF NOT EXISTS stock_batch_allocations (
          id SERIAL PRIMARY KEY,
          outbound_stock_record_id INTEGER NOT NULL REFERENCES stock_records(id) ON DELETE CASCADE,
          source_batch_id INTEGER NULL REFERENCES stock_records(id) ON DELETE RESTRICT,
          item_type VARCHAR(32) NOT NULL CHECK (item_type IN ('PRODUCT', 'MATERIAL')),
          fk_id INTEGER NOT NULL,
          allocated_qty NUMERIC(18, 4) NOT NULL CHECK (allocated_qty > 0),
          unit_cost NUMERIC(18, 4) NOT NULL DEFAULT 0,
          allocation_type VARCHAR(32) NOT NULL DEFAULT 'FIFO_BATCH'
            CHECK (allocation_type IN ('FIFO_BATCH', 'EXPLICIT_BATCH', 'UNMATCHED')),
          status VARCHAR(32) NOT NULL DEFAULT 'ACTIVE'
            CHECK (status IN ('ACTIVE', 'REVERSED')),
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
      `);
      await db.query(`
        CREATE INDEX IF NOT EXISTS idx_sba_outbound_record
          ON stock_batch_allocations (outbound_stock_record_id);
      `);
      await db.query(`
        CREATE INDEX IF NOT EXISTS idx_sba_source_batch_status
          ON stock_batch_allocations (source_batch_id, status);
      `);
      await db.query(`
        CREATE INDEX IF NOT EXISTS idx_sba_identity_status
          ON stock_batch_allocations (item_type, fk_id, status);
      `);
      await db.query(`
        ALTER TABLE idempotency_keys
          ADD COLUMN IF NOT EXISTS reference_type VARCHAR(64) NULL,
          ADD COLUMN IF NOT EXISTS reference_id INTEGER NULL,
          ADD COLUMN IF NOT EXISTS response_snapshot JSONB NULL;
      `);
      // Only alter conversion_records if the table exists (optional module safe)
      await db.query(`
        DO $$
        BEGIN
          IF EXISTS (
            SELECT 1 FROM information_schema.tables
            WHERE table_schema = 'public' AND table_name = 'conversion_records'
          ) THEN
            ALTER TABLE conversion_records
              ADD COLUMN IF NOT EXISTS production_metadata JSONB NULL;
          END IF;
        END $$;
      `);
    },
  },
  {
    version: '20261206_004_conversion_workflow_and_cost_precision',
    name: 'Widen unit-cost columns to NUMERIC(18,4) and add conversion workflow audit & lineage constraints',
    async up(db) {
      // 1. Widen inventory unit-cost columns to 4 decimal places (lossless)
      await db.query(`
        ALTER TABLE stock_records
          ALTER COLUMN cost TYPE NUMERIC(18, 4),
          ADD COLUMN IF NOT EXISTS conversion_record_id INTEGER NULL,
          ADD COLUMN IF NOT EXISTS conversion_movement_slot VARCHAR(128) NULL;
      `);

      await db.query(`
        ALTER TABLE stock_current_values
          ALTER COLUMN last_cost TYPE NUMERIC(18, 4);
      `);

      await db.query(`
        CREATE INDEX IF NOT EXISTS idx_stock_conversion_record_id
          ON stock_records (conversion_record_id)
          WHERE conversion_record_id IS NOT NULL;
      `);

      await db.query(`
        CREATE UNIQUE INDEX IF NOT EXISTS uq_stock_original_conversion_slot
          ON stock_records (conversion_record_id, conversion_movement_slot)
          WHERE conversion_record_id IS NOT NULL
            AND conversion_movement_slot IS NOT NULL
            AND COALESCE(entry_kind, 'ORIGINAL') = 'ORIGINAL'
            AND "deletedAt" IS NULL;
      `);

      // 2. Guard stock_batch_allocations if any prior bootstrap created unused NOT NULL sku
      await db.query(`
        DO $$
        BEGIN
          IF EXISTS (
            SELECT 1 FROM information_schema.columns
            WHERE table_schema = 'public'
              AND table_name = 'stock_batch_allocations'
              AND column_name = 'sku'
          ) THEN
            ALTER TABLE stock_batch_allocations ALTER COLUMN sku DROP NOT NULL;
          END IF;
        END $$;
      `);

      // 3. Optional-module-safe conversion_records & conversion_templates schema hardening
      await db.query(`
        DO $$
        BEGIN
          IF EXISTS (
            SELECT 1 FROM information_schema.tables
            WHERE table_schema = 'public' AND table_name = 'conversion_records'
          ) THEN
            ALTER TABLE conversion_records
              ALTER COLUMN total_input_cost TYPE NUMERIC(18, 4),
              ADD COLUMN IF NOT EXISTS template_snapshot JSONB NULL,
              ADD COLUMN IF NOT EXISTS requested_output_qty NUMERIC(18, 4) NULL,
              ADD COLUMN IF NOT EXISTS scale_factor NUMERIC(18, 6) NULL,
              ADD COLUMN IF NOT EXISTS submission_idempotency_key VARCHAR(255) NULL,
              ADD COLUMN IF NOT EXISTS submitted_at TIMESTAMPTZ NULL,
              ADD COLUMN IF NOT EXISTS approved_by INTEGER NULL,
              ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ NULL,
              ADD COLUMN IF NOT EXISTS approval_remarks TEXT NULL,
              ADD COLUMN IF NOT EXISTS rejected_by INTEGER NULL,
              ADD COLUMN IF NOT EXISTS rejected_at TIMESTAMPTZ NULL,
              ADD COLUMN IF NOT EXISTS rejection_reason TEXT NULL,
              ADD COLUMN IF NOT EXISTS executed_by INTEGER NULL,
              ADD COLUMN IF NOT EXISTS executed_at TIMESTAMPTZ NULL,
              ADD COLUMN IF NOT EXISTS status_history JSONB NOT NULL DEFAULT '[]'::jsonb;
          END IF;
        END $$;
      `);

      await db.query(`
        DO $$
        BEGIN
          IF EXISTS (
            SELECT 1 FROM information_schema.tables
            WHERE table_schema = 'public' AND table_name = 'conversion_records'
          ) THEN
            CREATE UNIQUE INDEX IF NOT EXISTS uq_conversion_records_submission_key
              ON conversion_records (submission_idempotency_key)
              WHERE submission_idempotency_key IS NOT NULL;

            CREATE INDEX IF NOT EXISTS idx_conversion_records_status_created
              ON conversion_records (status, "createdAt" DESC)
              WHERE "deletedAt" IS NULL;

            CREATE INDEX IF NOT EXISTS idx_conversion_records_created_by
              ON conversion_records (created_by, "createdAt" DESC);
          END IF;
        END $$;
      `);

      await db.query(`
        DO $$
        BEGIN
          IF EXISTS (
            SELECT 1 FROM information_schema.tables
            WHERE table_schema = 'public' AND table_name = 'conversion_templates'
          ) THEN
            ALTER TABLE conversion_templates
              DROP CONSTRAINT IF EXISTS conversion_templates_template_name_key;
            DROP INDEX IF EXISTS conversion_templates_template_name_key;
            CREATE UNIQUE INDEX IF NOT EXISTS uq_conversion_templates_active_name
              ON conversion_templates (LOWER(template_name))
              WHERE "deletedAt" IS NULL;
          END IF;
        END $$;
      `);
    },
  },
  {
    version: '20261206_005_ensure_core_partial_indexes',
    name: 'Ensure partial unique billing allocation index and active product inventory index exist on fresh databases',
    async up(db) {
      // 1. Authoritative active product inventory index (used by CurrentInventoryService)
      await db.query(`
        CREATE INDEX IF NOT EXISTS idx_stock_active_product_inventory
          ON stock_records (fk_id)
          WHERE item_type = 'PRODUCT' AND status = 'ACTIVE' AND "deletedAt" IS NULL;
      `);

      // 2. Ensure sales_effect column exists on stock_records even if sales-billing is disabled
      await db.query(`
        ALTER TABLE stock_records
          ADD COLUMN IF NOT EXISTS bill_id INTEGER NULL,
          ADD COLUMN IF NOT EXISTS sales_effect VARCHAR(32) NULL;
      `);

      // 3. Optional-module-safe active line reservation uniqueness on bill_allocations:
      //    An item_sale_id can have historical RELEASED rows after bill edits,
      //    but at most ONE ACTIVE allocation row at any point in time.
      await db.query(`
        DO $$
        BEGIN
          IF EXISTS (
            SELECT 1 FROM information_schema.tables
            WHERE table_schema = 'public' AND table_name = 'bill_allocations'
          ) THEN
            CREATE INDEX IF NOT EXISTS idx_bill_allocations_inventory_status
              ON bill_allocations (item_type, fk_id, status);
            CREATE INDEX IF NOT EXISTS idx_bill_allocations_bill_status
              ON bill_allocations (bill_id, status);
            CREATE UNIQUE INDEX IF NOT EXISTS uq_bill_allocation_active_line
              ON bill_allocations (item_sale_id)
              WHERE status = 'ACTIVE';
          END IF;
        END $$;
      `);
    },
  },
  {
    version: '20261207_006_variant_no_and_quantity_precision',
    name: 'Convert quantity columns to exact NUMERIC(18,4) without rounding and add validated variant_no constraints on product and material',
    async up(db) {
      await db.transaction(async (transaction) => {
        // 1. Pre-flight exact preservation check for DOUBLE PRECISION -> NUMERIC(18,4)
        //    Refuses to round or alter any historical quantity value.
        await db.query(
          `
          DO $$
          DECLARE
            bad_rec RECORD;
          BEGIN
            FOR bad_rec IN
              SELECT 'product.quantity' AS col_ref, id, quantity::text AS raw_val
              FROM product
              WHERE quantity IS NOT NULL
                AND (SCALE((quantity::text)::numeric) > 4 OR ABS((quantity::text)::numeric) >= 100000000000000)
              UNION ALL
              SELECT 'material.quantity' AS col_ref, id, quantity::text AS raw_val
              FROM material
              WHERE quantity IS NOT NULL
                AND (SCALE((quantity::text)::numeric) > 4 OR ABS((quantity::text)::numeric) >= 100000000000000)
              UNION ALL
              SELECT 'stock_records.qty' AS col_ref, id, qty::text AS raw_val
              FROM stock_records
              WHERE qty IS NOT NULL
                AND (SCALE((qty::text)::numeric) > 4 OR ABS((qty::text)::numeric) >= 100000000000000)
              LIMIT 1
            LOOP
              RAISE EXCEPTION
                '[MIGRATION ABORT] Exact NUMERIC(18,4) conversion impossible without rounding on % (id=%, value=%)',
                bad_rec.col_ref, bad_rec.id, bad_rec.raw_val;
            END LOOP;
          END $$;
          `,
          { transaction },
        );

        // 2. Convert FLOAT/INTEGER/2-dp quantity columns to exact NUMERIC(18,4)
        await db.query(
          `
          ALTER TABLE product
            ALTER COLUMN quantity TYPE NUMERIC(18, 4)
            USING (quantity::text)::numeric;

          ALTER TABLE material
            ALTER COLUMN quantity TYPE NUMERIC(18, 4)
            USING (material.quantity::text)::numeric;

          ALTER TABLE stock_records
            ALTER COLUMN qty TYPE NUMERIC(18, 4)
            USING (qty::text)::numeric;

          ALTER TABLE stock_current_values
            ALTER COLUMN current_quantity TYPE NUMERIC(18, 4);

          ALTER TABLE stock_monthly_summaries
            ALTER COLUMN opening_qty TYPE NUMERIC(18, 4),
            ALTER COLUMN in_qty TYPE NUMERIC(18, 4),
            ALTER COLUMN out_qty TYPE NUMERIC(18, 4),
            ALTER COLUMN closing_qty TYPE NUMERIC(18, 4);

          DO $$
          BEGIN
            IF EXISTS (
              SELECT 1 FROM information_schema.tables
              WHERE table_schema = 'public' AND table_name = 'item_sales'
            ) THEN
              ALTER TABLE item_sales
                ALTER COLUMN quantity TYPE NUMERIC(18, 4)
                USING quantity::numeric;
            END IF;
          END $$;
          `,
          { transaction },
        );

        // 3. Pre-validate ALL active & soft-deleted Product and Material rows
        await db.query(
          `
          DO $$
          DECLARE
            bad_row RECORD;
            dup_row RECORD;
          BEGIN
            FOR bad_row IN
              SELECT 'product' AS tbl, id, sku, variant_id
              FROM product
              WHERE sku IS NULL OR BTRIM(sku) = '' OR sku <> BTRIM(sku) OR POSITION('*' IN sku) > 0
                 OR variant_id IS NULL OR BTRIM(variant_id) = '' OR variant_id <> BTRIM(variant_id)
                 OR NOT (
                   variant_id = sku
                   OR (
                     ARRAY_LENGTH(STRING_TO_ARRAY(variant_id, '*'), 1) = 2
                     AND SPLIT_PART(variant_id, '*', 1) = sku
                     AND SPLIT_PART(variant_id, '*', 2) ~ '^[1-9][0-9]*$'
                   )
                 )
              UNION ALL
              SELECT 'material' AS tbl, id, sku, variant_id
              FROM material
              WHERE sku IS NULL OR BTRIM(sku) = '' OR sku <> BTRIM(sku) OR POSITION('*' IN sku) > 0
                 OR variant_id IS NULL OR BTRIM(variant_id) = '' OR variant_id <> BTRIM(variant_id)
                 OR NOT (
                   variant_id = sku
                   OR (
                     ARRAY_LENGTH(STRING_TO_ARRAY(variant_id, '*'), 1) = 2
                     AND SPLIT_PART(variant_id, '*', 1) = sku
                     AND SPLIT_PART(variant_id, '*', 2) ~ '^[1-9][0-9]*$'
                   )
                 )
              LIMIT 1
            LOOP
              RAISE EXCEPTION
                '[MIGRATION ABORT] Malformed or ambiguous SKU/variant_id in % (id=%, sku=%, variant_id=%)',
                bad_row.tbl, bad_row.id, bad_row.sku, bad_row.variant_id;
            END LOOP;

            FOR dup_row IN
              SELECT 'product' AS tbl, UPPER(sku) AS norm_sku,
                     CASE WHEN variant_id = sku THEN 0 ELSE SPLIT_PART(variant_id, '*', 2)::integer END AS v_no,
                     COUNT(*) AS cnt
              FROM product
              GROUP BY UPPER(sku), CASE WHEN variant_id = sku THEN 0 ELSE SPLIT_PART(variant_id, '*', 2)::integer END
              HAVING COUNT(*) > 1
              UNION ALL
              SELECT 'material' AS tbl, UPPER(sku) AS norm_sku,
                     CASE WHEN variant_id = sku THEN 0 ELSE SPLIT_PART(variant_id, '*', 2)::integer END AS v_no,
                     COUNT(*) AS cnt
              FROM material
              GROUP BY UPPER(sku), CASE WHEN variant_id = sku THEN 0 ELSE SPLIT_PART(variant_id, '*', 2)::integer END
              HAVING COUNT(*) > 1
              LIMIT 1
            LOOP
              RAISE EXCEPTION
                '[MIGRATION ABORT] Duplicate (sku, variant_no) detected in % for sku=%, variant_no=%',
                dup_row.tbl, dup_row.norm_sku, dup_row.v_no;
            END LOOP;
          END $$;
          `,
          { transaction },
        );

        // 4. Add variant_no metadata column, populate verified values, and enforce DB constraints
        await db.query(
          `
          ALTER TABLE product
            ADD COLUMN IF NOT EXISTS variant_no INTEGER;

          UPDATE product
          SET variant_no = CASE
            WHEN variant_id = sku THEN 0
            ELSE SPLIT_PART(variant_id, '*', 2)::INTEGER
          END
          WHERE variant_no IS NULL;

          ALTER TABLE product
            ALTER COLUMN variant_no SET DEFAULT 0,
            ALTER COLUMN variant_no SET NOT NULL;

          DO $$
          BEGIN
            IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_product_sku_clean') THEN
              ALTER TABLE product ADD CONSTRAINT chk_product_sku_clean
                CHECK (BTRIM(sku) <> '' AND sku = BTRIM(sku) AND POSITION('*' IN sku) = 0);
            END IF;
            IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_product_variant_no_nonneg') THEN
              ALTER TABLE product ADD CONSTRAINT chk_product_variant_no_nonneg
                CHECK (variant_no >= 0);
            END IF;
            IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_product_variant_identity') THEN
              ALTER TABLE product ADD CONSTRAINT chk_product_variant_identity
                CHECK (
                  (variant_no = 0 AND variant_id = sku)
                  OR (variant_no > 0 AND variant_id = (sku || '*' || variant_no::text))
                );
            END IF;
          END $$;

          CREATE UNIQUE INDEX IF NOT EXISTS uq_product_sku_variant_no
            ON product (UPPER(sku), variant_no);

          ALTER TABLE material
            ADD COLUMN IF NOT EXISTS variant_no INTEGER;

          UPDATE material
          SET variant_no = CASE
            WHEN variant_id = sku THEN 0
            ELSE SPLIT_PART(variant_id, '*', 2)::INTEGER
          END
          WHERE variant_no IS NULL;

          ALTER TABLE material
            ALTER COLUMN variant_no SET DEFAULT 0,
            ALTER COLUMN variant_no SET NOT NULL;

          DO $$
          BEGIN
            IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_material_sku_clean') THEN
              ALTER TABLE material ADD CONSTRAINT chk_material_sku_clean
                CHECK (BTRIM(sku) <> '' AND sku = BTRIM(sku) AND POSITION('*' IN sku) = 0);
            END IF;
            IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_material_variant_no_nonneg') THEN
              ALTER TABLE material ADD CONSTRAINT chk_material_variant_no_nonneg
                CHECK (variant_no >= 0);
            END IF;
            IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_material_variant_identity') THEN
              ALTER TABLE material ADD CONSTRAINT chk_material_variant_identity
                CHECK (
                  (variant_no = 0 AND variant_id = sku)
                  OR (variant_no > 0 AND variant_id = (sku || '*' || variant_no::text))
                );
            END IF;
          END $$;

          CREATE UNIQUE INDEX IF NOT EXISTS uq_material_sku_variant_no
            ON material (UPPER(sku), variant_no);
          `,
          { transaction },
        );
      });
    },
  },
  {
    version: '20261208_007',
    name: 'memo_fields_and_adjustment_qty_precision',
    up: async (db) => {
      await db.transaction(async (transaction) => {
        const [[adjCheck]] = await db.query(
          `SELECT COUNT(*)::int AS cnt FROM stock_adjustments WHERE qty IS NOT NULL AND qty::numeric <> ROUND(qty::numeric, 4)`,
          { transaction },
        );
        if (adjCheck && adjCheck.cnt > 0) {
          throw new Error(`Aborting migration: ${adjCheck.cnt} stock_adjustments rows would lose precision`);
        }

        await db.query(
          `
          ALTER TABLE stock_adjustments
            ALTER COLUMN qty TYPE NUMERIC(18, 4) USING qty::NUMERIC(18, 4);

          ALTER TABLE product
            ADD COLUMN IF NOT EXISTS memo_unit VARCHAR(100) NULL,
            ADD COLUMN IF NOT EXISTS memo_capacity VARCHAR(120) NULL;

          ALTER TABLE material
            ADD COLUMN IF NOT EXISTS memo_unit VARCHAR(100) NULL,
            ADD COLUMN IF NOT EXISTS memo_capacity VARCHAR(120) NULL;
          `,
          { transaction },
        );
      });
    },
  },
  {
    version: '20261208_008',
    name: 'material_optional_mrp_qty_and_opening_stock_guard',
    up: async (db) => {
      await db.transaction(async (transaction) => {
        const [dupOpening] = await db.query(
          `SELECT item_type, fk_id, COUNT(*)::int AS cnt
           FROM stock_records
           WHERE source = 'OPENING_STOCK' AND status = 'ACTIVE' AND "deletedAt" IS NULL
           GROUP BY item_type, fk_id
           HAVING COUNT(*) > 1`,
          { transaction },
        );
        if (dupOpening.length > 0) {
          throw new Error(`Aborting migration: ${dupOpening.length} duplicate OPENING_STOCK identities found`);
        }

        await db.query(
          `
          ALTER TABLE material
            ALTER COLUMN mrp DROP NOT NULL,
            ALTER COLUMN mrp DROP DEFAULT,
            ALTER COLUMN quantity DROP NOT NULL,
            ALTER COLUMN quantity DROP DEFAULT;

          CREATE UNIQUE INDEX IF NOT EXISTS uq_stock_opening_per_identity
            ON stock_records (item_type, fk_id)
            WHERE source = 'OPENING_STOCK'
              AND status = 'ACTIVE'
              AND "deletedAt" IS NULL;
          `,
          { transaction },
        );
      });
    },
  },
  {
    version: '20261208_009',
    name: 'conversion_template_versioning',
    up: async (db) => {
      await db.transaction(async (transaction) => {
        await db.query(
          `
          ALTER TABLE conversion_templates
            ADD COLUMN IF NOT EXISTS version INTEGER NOT NULL DEFAULT 1;

          DO $$
          BEGIN
            IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_conversion_templates_version_pos') THEN
              ALTER TABLE conversion_templates
                ADD CONSTRAINT chk_conversion_templates_version_pos CHECK (version >= 1);
            END IF;
          END $$;

          ALTER TABLE conversion_records
            ADD COLUMN IF NOT EXISTS template_version INTEGER NULL;
          `,
          { transaction },
        );
      });
    },
  },
  {
    version: '20261208_010',
    name: 'bills_negative_sale_and_actor_audit',
    up: async (db) => {
      await db.transaction(async (transaction) => {
        await db.query(
          `
          ALTER TABLE bills
            ADD COLUMN IF NOT EXISTS is_negative_sale BOOLEAN NOT NULL DEFAULT FALSE,
            ADD COLUMN IF NOT EXISTS negative_sale_details JSONB NULL,
            ADD COLUMN IF NOT EXISTS approved_by INTEGER NULL,
            ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ NULL,
            ADD COLUMN IF NOT EXISTS rejected_by INTEGER NULL,
            ADD COLUMN IF NOT EXISTS rejected_at TIMESTAMPTZ NULL;
          `,
          { transaction },
        );
      });
    },
  },
  {
    version: '20261208_011',
    name: 'sales_refunds_independent_tracks',
    up: async (db) => {
      await db.transaction(async (transaction) => {
        await db.query(
          `
          CREATE TABLE IF NOT EXISTS sales_refunds (
            id SERIAL PRIMARY KEY,
            refund_number VARCHAR(255) NOT NULL UNIQUE,
            bill_id INTEGER NOT NULL REFERENCES bills(id) ON UPDATE CASCADE ON DELETE RESTRICT,
            bill_number VARCHAR(255) NOT NULL,
            status VARCHAR(32) NOT NULL DEFAULT 'PENDING'
              CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED', 'COMPLETED')),
            approval_status VARCHAR(32) NOT NULL DEFAULT 'REQUESTED'
              CHECK (approval_status IN ('REQUESTED', 'APPROVED', 'REJECTED')),
            financial_status VARCHAR(32) NOT NULL DEFAULT 'PENDING_APPROVAL'
              CHECK (financial_status IN ('PENDING_APPROVAL', 'AWAITING_SETTLEMENT', 'PARTIALLY_SETTLED', 'SETTLED', 'CANCELLED')),
            physical_status VARCHAR(40) NOT NULL DEFAULT 'AWAITING_RECEIPT'
              CHECK (physical_status IN ('NOT_REQUIRED', 'AWAITING_RECEIPT', 'PARTIALLY_RECEIVED', 'RECEIVED_PENDING_INSPECTION', 'PARTIALLY_INSPECTED', 'COMPLETED', 'CANCELLED')),
            return_expected BOOLEAN NOT NULL DEFAULT TRUE,
            refund_amount NUMERIC(12, 2) NOT NULL CHECK (refund_amount >= 0),
            settled_amount NUMERIC(12, 2) NOT NULL DEFAULT 0 CHECK (settled_amount >= 0 AND settled_amount <= refund_amount),
            reason TEXT NULL,
            remarks TEXT NULL,
            approval_remarks TEXT NULL,
            rejection_reason TEXT NULL,
            requested_by INTEGER NULL,
            requested_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            approved_by INTEGER NULL,
            approved_at TIMESTAMPTZ NULL,
            rejected_by INTEGER NULL,
            rejected_at TIMESTAMPTZ NULL,
            settled_by INTEGER NULL,
            settled_at TIMESTAMPTZ NULL,
            request_idempotency_key VARCHAR(255) NULL UNIQUE,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
          );

          CREATE TABLE IF NOT EXISTS sales_refund_lines (
            id SERIAL PRIMARY KEY,
            sales_refund_id INTEGER NOT NULL REFERENCES sales_refunds(id) ON UPDATE CASCADE ON DELETE CASCADE,
            item_sale_id INTEGER NOT NULL REFERENCES item_sales(id) ON UPDATE CASCADE ON DELETE RESTRICT,
            product_id INTEGER NOT NULL REFERENCES product(id) ON UPDATE CASCADE ON DELETE RESTRICT,
            sku VARCHAR(255) NULL,
            variant_no INTEGER NOT NULL DEFAULT 0,
            variant_id VARCHAR(255) NULL,
            product_name VARCHAR(255) NOT NULL,
            unit VARCHAR(64) NULL,
            sold_qty_snapshot NUMERIC(18, 4) NOT NULL,
            prior_refunded_qty_snapshot NUMERIC(18, 4) NOT NULL DEFAULT 0,
            refund_qty NUMERIC(18, 4) NOT NULL CHECK (refund_qty > 0),
            unit_price_snapshot NUMERIC(12, 2) NOT NULL,
            line_refund_amount NUMERIC(12, 2) NOT NULL CHECK (line_refund_amount >= 0),
            received_qty NUMERIC(18, 4) NOT NULL DEFAULT 0,
            accepted_restock_qty NUMERIC(18, 4) NOT NULL DEFAULT 0,
            damaged_rejected_qty NUMERIC(18, 4) NOT NULL DEFAULT 0,
            stock_restored_qty NUMERIC(18, 4) NOT NULL DEFAULT 0,
            restock_unit_cost NUMERIC(18, 4) NOT NULL DEFAULT 0,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            CHECK (received_qty >= 0 AND received_qty <= refund_qty),
            CHECK (accepted_restock_qty >= 0 AND damaged_rejected_qty >= 0),
            CHECK (accepted_restock_qty + damaged_rejected_qty <= received_qty),
            CHECK (stock_restored_qty = accepted_restock_qty)
          );

          CREATE TABLE IF NOT EXISTS sales_refund_events (
            id SERIAL PRIMARY KEY,
            sales_refund_id INTEGER NOT NULL REFERENCES sales_refunds(id) ON UPDATE CASCADE ON DELETE CASCADE,
            sales_refund_line_id INTEGER NULL REFERENCES sales_refund_lines(id) ON UPDATE CASCADE ON DELETE CASCADE,
            event_type VARCHAR(40) NOT NULL
              CHECK (event_type IN ('REQUESTED', 'APPROVED', 'REJECTED', 'FINANCIAL_SETTLED', 'GOODS_RECEIVED', 'GOODS_INSPECTED', 'STOCK_RESTORED')),
            qty NUMERIC(18, 4) NULL,
            amount NUMERIC(12, 2) NULL,
            actor_id INTEGER NOT NULL,
            idempotency_key VARCHAR(255) NULL UNIQUE,
            metadata JSONB NULL,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
          );

          ALTER TABLE stock_records
            ADD COLUMN IF NOT EXISTS sales_refund_id INTEGER NULL,
            ADD COLUMN IF NOT EXISTS sales_refund_line_id INTEGER NULL,
            ADD COLUMN IF NOT EXISTS sales_refund_event_id INTEGER NULL;

          CREATE UNIQUE INDEX IF NOT EXISTS uq_stock_sales_refund_event
            ON stock_records (sales_refund_event_id)
            WHERE sales_refund_event_id IS NOT NULL
              AND status = 'ACTIVE'
              AND "deletedAt" IS NULL;
          `,
          { transaction },
        );
      });
    },
  },
  {
    version: '20261209_012',
    name: 'drop_redundant_bill_negative_sale_columns',
    up: async (db) => {
      await db.transaction(async (transaction) => {
        await db.query(
          `
          ALTER TABLE bills
            DROP COLUMN IF EXISTS is_negative_sale,
            DROP COLUMN IF EXISTS negative_sale_details,
            DROP COLUMN IF EXISTS approved_by,
            DROP COLUMN IF EXISTS approved_at;
          `,
          { transaction },
        );
      });
    },
  },
  {
    version: '20261209_013',
    name: 'quick_refund_and_supervisor_code',
    up: async (db) => {
      await db.transaction(async (transaction) => {
        await db.query(
          `
          ALTER TABLE "user"
            ADD COLUMN IF NOT EXISTS supervisor_code VARCHAR(5) NULL;

          DO $$
          BEGIN
            IF NOT EXISTS (
              SELECT 1 FROM pg_constraint WHERE conname = 'chk_user_supervisor_code_5_digits'
            ) THEN
              ALTER TABLE "user"
                ADD CONSTRAINT chk_user_supervisor_code_5_digits
                CHECK (supervisor_code IS NULL OR supervisor_code ~ '^[0-9]{5}$');
            END IF;
          END $$;

          CREATE UNIQUE INDEX IF NOT EXISTS uq_user_supervisor_code
            ON "user" (supervisor_code)
            WHERE supervisor_code IS NOT NULL AND deleted_at IS NULL;

          ALTER TABLE sales_refunds
            ADD COLUMN IF NOT EXISTS refund_mode VARCHAR(16) NOT NULL DEFAULT 'STANDARD',
            ADD COLUMN IF NOT EXISTS requested_by_name VARCHAR(255) NULL,
            ADD COLUMN IF NOT EXISTS authorized_by_name VARCHAR(255) NULL;

          DO $$
          BEGIN
            IF NOT EXISTS (
              SELECT 1 FROM pg_constraint WHERE conname = 'chk_sales_refunds_refund_mode'
            ) THEN
              ALTER TABLE sales_refunds
                ADD CONSTRAINT chk_sales_refunds_refund_mode
                CHECK (refund_mode IN ('STANDARD', 'QUICK'));
            END IF;
          END $$;
          `,
          { transaction },
        );
      });
    },
  },
  {
    version: '20261209_014',
    name: 'company_and_print_settings',
    up: async (db) => {
      await db.transaction(async (transaction) => {
        await db.query(
          `
          CREATE TABLE IF NOT EXISTS system_settings (
            setting_key VARCHAR(64) PRIMARY KEY,
            value JSONB NOT NULL DEFAULT '{}'::jsonb,
            updated_by INTEGER NULL REFERENCES "user"(id) ON DELETE SET NULL,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
          );

          INSERT INTO system_settings (setting_key, value, created_at, updated_at)
          VALUES
            ('company_info', '{}'::jsonb, NOW(), NOW()),
            ('print_settings', '{}'::jsonb, NOW(), NOW())
          ON CONFLICT (setting_key) DO NOTHING;
          `,
          { transaction },
        );
      });
    },
  },
];

const REQUIRED_CORE_TABLES = [
  'user',
  'product',
  'material',
  'customer',
  'vendor',
  'stock_records',
  'stock_batch_allocations',
  'stock_current_values',
  'idempotency_keys',
];

async function ensureMigrationsTable(db) {
  await db.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version VARCHAR(128) PRIMARY KEY,
      name VARCHAR(255) NOT NULL,
      environment VARCHAR(64) NOT NULL,
      execution_ms INTEGER NOT NULL DEFAULT 0,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
}

export async function getMigrationStatusSummary(db = sequelize) {
  const [tableRows] = await db.query(
    `SELECT table_name
     FROM information_schema.tables
     WHERE table_schema = 'public'`,
  );
  const existingTables = new Set(tableRows.map((r) => r.table_name));
  const missingCoreTables = REQUIRED_CORE_TABLES.filter((t) => !existingTables.has(t));

  let appliedVersions = new Set();
  if (existingTables.has('schema_migrations')) {
    const [migRows] = await db.query('SELECT version FROM schema_migrations ORDER BY version ASC');
    appliedVersions = new Set(migRows.map((r) => r.version));
  }

  const pendingMigrations = MIGRATIONS
    .filter((m) => !appliedVersions.has(m.version))
    .map((m) => m.version);

  return {
    schemaReady: missingCoreTables.length === 0,
    migrationsTablePresent: existingTables.has('schema_migrations'),
    appliedCount: appliedVersions.size,
    totalDefined: MIGRATIONS.length,
    pendingMigrations,
    missingCoreTables,
  };
}

function printBanner(action) {
  console.log('==============================================================');
  console.log(` IMS DATABASE MIGRATION RUNNER — ACTION: ${action.toUpperCase()}`);
  console.log(` Environment Mode (IMS_ENV) : ${config.env.mode}`);
  console.log(` Node Environment (NODE_ENV): ${config.env.nodeEnv}`);
  console.log(` Target Database (Masked)   : ${config.db.maskedTarget}`);
  console.log('==============================================================');
}

async function runCli() {
  const args = process.argv.slice(2);
  const action = (args.find((a) => !a.startsWith('--')) || 'status').toLowerCase();
  const confirmProduction =
    args.includes('--confirm-production') ||
    process.env.CONFIRM_PRODUCTION_MIGRATION === 'YES';

  assertValidBackendConfig(config);
  printBanner(action);

  if (action === 'up' && config.env.isProduction && !confirmProduction) {
    console.error(
      '[SAFETY BLOCK] Refusing to run database migrations against IMS_ENV="production" without explicit confirmation.\n' +
        'Take a verified database backup first, then execute:\n' +
        '  IMS_ENV=production node src/scripts/db-migrate.js up --confirm-production',
    );
    process.exit(1);
  }

  try {
    await sequelize.authenticate();

    if (action === 'status') {
      const status = await getMigrationStatusSummary(sequelize);
      console.log('Schema Ready         :', status.schemaReady ? 'YES' : 'NO');
      console.log('Tracking Table       :', status.migrationsTablePresent ? 'PRESENT' : 'NOT INITIALIZED');
      console.log(`Applied Migrations   : ${status.appliedCount} / ${status.totalDefined}`);
      if (status.missingCoreTables.length > 0) {
        console.log('Missing Core Tables  :', status.missingCoreTables.join(', '));
      }
      if (status.pendingMigrations.length > 0) {
        console.log('Pending Migrations   :', status.pendingMigrations.join(', '));
      } else {
        console.log('Pending Migrations   : None');
      }
      await sequelize.close();
      process.exit(status.schemaReady ? 0 : 2);
    }

    if (action !== 'up') {
      console.error(`Unsupported migration command "${action}". Use "status" or "up".`);
      await sequelize.close();
      process.exit(1);
    }

    await ensureMigrationsTable(sequelize);
    const [appliedRows] = await sequelize.query('SELECT version FROM schema_migrations');
    const appliedSet = new Set(appliedRows.map((r) => r.version));

    let executed = 0;
    for (const migration of MIGRATIONS) {
      if (appliedSet.has(migration.version)) {
        console.log(`[SKIP] ${migration.version} (${migration.name}) — already recorded`);
        continue;
      }
      const started = Date.now();
      console.log(`[APPLYING] ${migration.version} — ${migration.name}...`);
      await migration.up(sequelize);
      const elapsed = Date.now() - started;
      await sequelize.query(
        `INSERT INTO schema_migrations (version, name, environment, execution_ms)
         VALUES (:version, :name, :env, :ms)
         ON CONFLICT (version) DO NOTHING`,
        {
          replacements: {
            version: migration.version,
            name: migration.name,
            env: config.env.mode,
            ms: elapsed,
          },
        },
      );
      executed += 1;
      console.log(`[DONE] ${migration.version} (${elapsed}ms)`);
    }

    console.log(`\nMigration run complete. Newly recorded migrations: ${executed}.`);
    await sequelize.close();
    process.exit(0);
  } catch (err) {
    console.error('[MIGRATION ERROR]', err?.message || err);
    await sequelize.close().catch(() => {});
    process.exit(1);
  }
}

const isMainModule =
  process.argv[1] &&
  import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').pop());

if (isMainModule) {
  runCli();
}
