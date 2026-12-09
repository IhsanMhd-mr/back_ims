import sequelize from '../../../config/db.js';

/**
 * Controlled lifecycle & removal migration utility for the optional
 * `stock-conversion` module (Phase 2.9).
 *
 * Note on historical ledger data:
 * Stock movements created by past conversions live in `stock_records` (owned by
 * `inventory-core` with `source = 'PRODUCTION'`) and have NO foreign-key
 * dependency on `conversion_templates` or `conversion_records`. Therefore,
 * archiving or dropping the `stock-conversion` module tables NEVER corrupts
 * historical ledger balances in `inventory-core`.
 *
 * Commands:
 *   node src/modules/stock-conversion/migrations/manage-module-data.js status
 *   node src/modules/stock-conversion/migrations/manage-module-data.js archive
 *   node src/modules/stock-conversion/migrations/manage-module-data.js drop --confirm
 */
const action = (process.argv[2] || 'status').toLowerCase();
const confirmed = process.argv.includes('--confirm');

try {
  await sequelize.authenticate();

  const [tables] = await sequelize.query(`
    SELECT
      to_regclass('public.conversion_templates') AS templates_table,
      to_regclass('public.conversion_records') AS records_table
  `);

  const fkDeps = await sequelize.query(
    `
    SELECT tc.table_name, kcu.column_name, ccu.table_name AS referenced_table
    FROM information_schema.table_constraints tc
    JOIN information_schema.key_column_usage kcu ON tc.constraint_name = kcu.constraint_name
    JOIN information_schema.constraint_column_usage ccu ON ccu.constraint_name = tc.constraint_name
    WHERE tc.constraint_type = 'FOREIGN KEY'
      AND ccu.table_name IN ('conversion_templates', 'conversion_records')
      AND tc.table_name NOT IN ('conversion_templates', 'conversion_records')
    `,
    { type: sequelize.QueryTypes.SELECT },
  );

  if (action === 'status') {
    let counts = { templates: 0, records: 0 };
    if (tables[0]?.templates_table) {
      const [tCount] = await sequelize.query(`SELECT COUNT(*)::int AS c FROM conversion_templates`, { type: sequelize.QueryTypes.SELECT });
      counts.templates = tCount.c;
    }
    if (tables[0]?.records_table) {
      const [rCount] = await sequelize.query(`SELECT COUNT(*)::int AS c FROM conversion_records`, { type: sequelize.QueryTypes.SELECT });
      counts.records = rCount.c;
    }
    console.log(JSON.stringify({ tables: tables[0], counts, externalForeignKeys: fkDeps }, null, 2));
  } else if (action === 'archive') {
    await sequelize.transaction(async (t) => {
      if (tables[0]?.templates_table) {
        await sequelize.query(`CREATE TABLE IF NOT EXISTS archive_conversion_templates AS TABLE conversion_templates`, { transaction: t });
      }
      if (tables[0]?.records_table) {
        await sequelize.query(`CREATE TABLE IF NOT EXISTS archive_conversion_records AS TABLE conversion_records`, { transaction: t });
      }
    });
    console.log('[StockConversion] Archived conversion_templates and conversion_records safely.');
  } else if (action === 'drop') {
    if (!confirmed) {
      throw new Error('Refusing to drop tables without explicit --confirm flag. Run `archive` first if retaining snapshots.');
    }
    if (fkDeps.length > 0) {
      throw new Error(`External foreign keys still reference conversion tables: ${JSON.stringify(fkDeps)}`);
    }
    await sequelize.transaction(async (t) => {
      await sequelize.query(`DROP TABLE IF EXISTS conversion_records`, { transaction: t });
      await sequelize.query(`DROP TABLE IF EXISTS conversion_templates`, { transaction: t });
    });
    console.log('[StockConversion] Dropped conversion_records and conversion_templates.');
  }
} catch (err) {
  console.error('[StockConversion Migration]', err.message);
  process.exitCode = 1;
} finally {
  await sequelize.close();
}
