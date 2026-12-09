import StockMonthlySummary from '../models/stock-summary.model.js';
import StockSummaryRepo from '../repositories/stockSummary.repository.js';
import StockSummaryService from '../services/stockSummary.service.js';
import { Stock } from '../models/stock.model.js';
import sequelize from '../config/db.js';
import { Op } from 'sequelize';
import StockRepo from '../repositories/stock.repository.js';

const StockSummaryController = {
  // GET /stock/monthly-summaries?year=2025&month=11&sku=SHIRT&variant_id=SHIRT-RED-M
  // GET /stock/monthly-summaries/:year/:month
  list: async (req, res) => {
    try {
      const where = {};
      // Support both query params and route params
      const year = req.params.year ? Number(req.params.year) : (req.query.year ? Number(req.query.year) : null);
      const month = req.params.month ? Number(req.params.month) : (req.query.month ? Number(req.query.month) : null);

      if (year && month) {
        const mm = String(month).padStart(2, '0');
        where.date = `${year}-${mm}-01`;
      } else if (year) {
        // KNOWN_ISSUES N8: with only a year supplied the date clause was skipped
        // entirely, so the "year" tab returned every summary for every year.
        where.date = { [Op.gte]: `${year}-01-01`, [Op.lte]: `${year}-12-31` };
      }
      if (req.query.item_type) where.item_type = req.query.item_type;
      if (req.query.sku) where.sku = req.query.sku;
      if (req.query.variant_id) where.variant_id = req.query.variant_id;

      // KNOWN_ISSUES N7: page/limit were ignored and no `meta` was returned, so
      // client pagination refetched the identical full result set every time.
      const page = Math.max(1, Number(req.query.page) || 1);
      const limit = Math.max(1, Number(req.query.limit) || 20);
      const offset = (page - 1) * limit;

      const { rows, count: total } = await StockMonthlySummary.findAndCountAll({
        where,
        order: [['date', 'DESC'], ['item_type', 'ASC'], ['sku', 'ASC']],
        limit,
        offset,
      });
      return res.status(200).json({
        success: true,
        data: rows,
        meta: { total, page, limit, pages: Math.ceil(total / limit) },
      });
    } catch (err) {
      return res.status(500).json({ success: false, message: err.message });
    }
  },

  getById: async (req, res) => {
    try {
      const id = Number(req.params.id);
      if (!id) return res.status(400).json({ success: false, message: 'Invalid id' });
      const row = await StockMonthlySummary.findByPk(id);
      if (!row) return res.status(404).json({ success: false, message: 'Not found' });
      return res.status(200).json({ success: true, data: row });
    } catch (err) {
      return res.status(500).json({ success: false, message: err.message });
    }
  },

  // Get monthly summaries by SKU (with optional date range filtering)
  getBySku: async (req, res) => {
    try {
      console.log('GetBySku Called', req.params, req.query);
      const sku = req.params.sku ? String(req.params.sku).trim() : null;
      const start_year = req.query.start_year ? Number(req.query.start_year) : null;
      const start_month = req.query.start_month ? Number(req.query.start_month) : null;
      const end_year = req.query.end_year ? Number(req.query.end_year) : null;
      const end_month = req.query.end_month ? Number(req.query.end_month) : null;

      if (!sku) return res.status(400).json({ success: false, message: 'SKU is required' });

      // Build the date range object for the repository
      const dateRange = {};
      const now = new Date();

      dateRange.start_year = start_year ?? now.getFullYear();
      dateRange.start_month = start_month ?? now.getMonth() + 1;

      dateRange.end_year = end_year ?? now.getFullYear();
      dateRange.end_month = end_month ?? now.getMonth() + 1;

      console.log('GetBySku []==[] Params:===>>>>>', { sku, ...dateRange });
      const result = await StockRepo.getStockViewBySku({ sku, ...dateRange });
      console.log('GetBySku [][][][] Result:===>>>>>', result);
      // Don't wrap result.data again - repository already returns { success, data }
      if (result.success) {
        return res.status(200).json({ success: true, data: result.data, query: { sku, start_year, start_month, end_year, end_month } });
      } else {
        return res.status(400).json({ success: false, message: result.message });
      }
    } catch (err) {
      return res.status(500).json({ success: false, message: err.message });
    }
  },

  getStackedSku: async (req, res) => {
    try {
      console.log('GetBySku Called', req.params, req.query);
      const sku = req.params.sku ? String(req.params.sku).trim() : null;
      const start_year = req.query.start_year ? Number(req.query.start_year) : null;
      const start_month = req.query.start_month ? Number(req.query.start_month) : null;
      const end_year = req.query.end_year ? Number(req.query.end_year) : null;
      const end_month = req.query.end_month ? Number(req.query.end_month) : null;

      // Build the date range object for the repository
      const dateRange = {};
      const now = new Date();

      dateRange.start_year = start_year ?? now.getFullYear();
      dateRange.start_month = start_month ?? now.getMonth() + 1;

      dateRange.end_year = end_year ?? now.getFullYear();
      dateRange.end_month = end_month ?? now.getMonth() + 1;

      console.log('GetBySku []==[] Params:===>>>>>', { sku, ...dateRange });
      // Pass sku to indicate single-SKU mode (getStackedStockView supports both)
      const result = await StockRepo.getStackedStockView({ sku, ...dateRange });
      console.log('GetBySku [][][][] Result:===>>>>>', result);
      // Don't wrap result.data again - repository already returns { success, data }
      if (result.success) {
        return res.status(200).json({ success: true, data: result.data, query: { sku, start_year, start_month, end_year, end_month } });
      } else {
        return res.status(400).json({ success: false, message: result.message });
      }
    } catch (err) {
      return res.status(500).json({ success: false, message: err.message });
    }
  },

  // Get stacked summaries for ALL SKUs - for bulk view
  getStackedAllSkus: async (req, res) => {
    try {
      const start_year = req.query.start_year ? Number(req.query.start_year) : null;
      const start_month = req.query.start_month ? Number(req.query.start_month) : null;
      const end_year = req.query.end_year ? Number(req.query.end_year) : null;
      const end_month = req.query.end_month ? Number(req.query.end_month) : null;

      // Default to current year/month if not provided
      const now = new Date();
      const dateRange = {};
      dateRange.start_year = start_year ?? now.getFullYear();
      dateRange.start_month = start_month ?? 1;
      dateRange.end_year = end_year ?? now.getFullYear();
      dateRange.end_month = end_month ?? now.getMonth() + 1;

      console.log('getStackedAllSkus Params:', dateRange);

      // Call without SKU to get all SKUs
      const result = await StockRepo.getStackedStockView(dateRange);

      if (result.success) {
        return res.status(200).json({
          success: true,
          data: result.data,
          query: {
            start_year: dateRange.start_year,
            start_month: dateRange.start_month,
            end_year: dateRange.end_year,
            end_month: dateRange.end_month
          }
        });
      } else {
        return res.status(400).json({ success: false, message: result.message });
      }
    } catch (err) {
      console.error('getStackedAllSkus ERROR:', err);
      return res.status(500).json({ success: false, message: err.message });
    }
  },


  create: async (req, res) => {
    try {
      const payload = req.body || {};
      req.query.date = req.query.date || null;
      req.query.variant_id = req.query.variant_id || null;
      req.query.sku = req.query.sku || null;
      payload.variant_id = payload.variant_id || req.query.variant_id;
      payload.sku = payload.sku || req.query.sku;

      payload.date = payload.date || req.query.date || new Date().toISOString().split('T')[0];
      const created = await StockSummaryService.generateMonthlySummary(payload);
      return res.status(201).json({ success: true, data: created });
    } catch (err) {
      return res.status(500).json({ success: false, message: err.message });
    }
  },

  // POST /stock/monthly-summaries/generate-from-last-month
  // Body: { year, month } - generates monthly summary for specified month
  generateFromLastMonth: async (req, res) => {
    try {
      let year = req.body?.year || req.query?.year || null;
      let month = req.body?.month || req.body?.month_number || req.query?.month || req.query?.month_number || null;
      
      // Default to previous month if not specified
      const now = new Date();
      if (!year || !month) {
        const prev = new Date(now.getFullYear(), now.getMonth() - 1, 1);
        year = prev.getFullYear();
        month = prev.getMonth() + 1;
      }
      
      year = Number(year);
      month = Number(month);
      
      if (!year || !month || month < 1 || month > 12) {
        return res.status(400).json({ success: false, message: 'Invalid year or month. Must be between 1-12.' });
      }

      const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
      const startStr = `${year}-${String(month).padStart(2, '0')}-01`;
      const endStr = `${year}-${String(month).padStart(2, '0')}-${String(daysInMonth).padStart(2, '0')}`;
      const monthDate = startStr;

      // Aggregate per item across stock_records
      const sql = `
        SELECT s.item_type, s.fk_id, MAX(s.sku) AS sku, MAX(s.variant_id) AS variant_id, MAX(s.item_name) AS item_name, MAX(s.unit) AS unit,
          COALESCE(SUM(CASE WHEN s.date < :start THEN (CASE WHEN s.movement_type = 'IN' THEN s.qty ELSE -s.qty END) ELSE 0 END),0) AS opening_qty,
          COALESCE(SUM(CASE WHEN s.date >= :start AND s.date <= :end AND s.movement_type = 'IN' THEN s.qty ELSE 0 END),0) AS in_qty,
          COALESCE(SUM(CASE WHEN s.date >= :start AND s.date <= :end AND s.movement_type = 'OUT' THEN s.qty ELSE 0 END),0) AS out_qty,
          COALESCE(SUM(CASE WHEN s.date < :start THEN (CASE WHEN s.movement_type = 'IN' THEN (COALESCE(s.cost,0) * COALESCE(s.qty,0)) ELSE -(COALESCE(s.cost,0) * COALESCE(s.qty,0)) END) ELSE 0 END),0) AS opening_value,
          COALESCE(SUM(CASE WHEN s.date >= :start AND s.date <= :end AND s.movement_type = 'IN' THEN (COALESCE(s.cost,0) * COALESCE(s.qty,0)) ELSE 0 END),0) AS in_value,
          COALESCE(SUM(CASE WHEN s.date >= :start AND s.date <= :end AND s.movement_type = 'OUT' THEN (COALESCE(s.cost,0) * COALESCE(s.qty,0)) ELSE 0 END),0) AS out_value
        FROM stock_records s
        WHERE s.date <= :end AND s.status = 'ACTIVE' AND s."deletedAt" IS NULL
        GROUP BY s.item_type, s.fk_id
      `;

      const groups = await sequelize.query(sql, { 
        replacements: { start: startStr, end: endStr }, 
        type: sequelize.QueryTypes.SELECT 
      });

      if (!groups || groups.length === 0) {
        return res.status(200).json({ 
          success: true, 
          month: monthDate, 
          count: 0, 
          message: 'No stock records found for this month' 
        });
      }

      let created = 0;
      let updated = 0;
      const errors = [];

      for (const g of groups) {
        try {
          const opening_qty = Number(g.opening_qty || 0);
          const in_qty = Number(g.in_qty || 0);
          const out_qty = Number(g.out_qty || 0);
          const closing_qty = opening_qty + in_qty - out_qty;

          const opening_value = Number(g.opening_value || 0);
          const in_value = Number(g.in_value || 0);
          const out_value = Number(g.out_value || 0);
          const closing_value = opening_value + in_value - out_value;

          const payload = {
            // KNOWN_ISSUES N3: this keyed on `month`, but StockMonthlySummary
            // declares `date` (DATEONLY, NOT NULL). Every group therefore threw
            // on an unknown attribute + a missing required column, the errors
            // were swallowed, and the endpoint returned success having written
            // nothing.
            date: monthDate,
            item_type: g.item_type,
            fk_id: Number(g.fk_id),
            sku: g.sku || null,
            variant_id: g.variant_id || null,
            item_name: g.item_name || null,
            opening_qty,
            in_qty,
            out_qty,
            closing_qty,
            opening_value,
            in_value,
            out_value,
            closing_value,
            unit: g.unit || null
          };

          // Upsert: update if exists, create if not
          const where = { date: monthDate, item_type: payload.item_type, fk_id: payload.fk_id };
          const [record, isCreated] = await StockMonthlySummary.findOrCreate({ 
            where, 
            defaults: payload 
          });

          if (!isCreated) {
            await record.update(payload);
            updated++;
          } else {
            created++;
          }
        } catch (itemErr) {
          errors.push({ item: g.sku, error: itemErr.message });
        }
      }

      return res.status(200).json({ 
        success: true, 
        month: monthDate, 
        period: { start: startStr, end: endStr },
        created,
        updated,
        total: created + updated,
        errors: errors.length > 0 ? errors : undefined
      });
    } catch (err) {
      return res.status(500).json({ 
        success: false, 
        message: err.message,
        endpoint: '/stock/monthly-summaries/generate-from-last-month'
      });
    }
  },

  // POST /stock/monthly-summaries/generate-daily
  // body/query: { year, month, asOf } - if omitted, defaults to current year/month and today
  // Aggregates ledger rows from month start up to asOf and upserts into the monthly summary for that month.
  generateDailyForMonth: async (req, res) => {
    try {
      let year = req.body?.year || req.query?.year || null;
      let month = req.body?.month || req.body?.month_number || req.query?.month || req.query?.month_number || null;
      const asOfRaw = req.body?.asOf || req.body?.as_of || req.query?.asOf || req.query?.as_of || null;
      const now = new Date();
      if (!year || !month) {
        year = now.getFullYear();
        month = now.getMonth() + 1;
      }
      year = Number(year);
      month = Number(month);
      if (!year || !month || month < 1 || month > 12) return res.status(400).json({ success: false, message: 'Invalid year/month' });

      // asOf defaults to today or provided date (must be within month)
      const asOf = asOfRaw ? new Date(asOfRaw) : new Date();
      // normalize asOf to date-only
      const asOfStr = asOf.toISOString().split('T')[0];

      const start = new Date(year, month - 1, 1);
      const startStr = start.toISOString().split('T')[0];

      // Ensure asOf falls within the target month; if not, clamp to last day of month
      const lastDay = new Date(year, month, 0);
      let endDate = asOf;
      if (asOf < start) endDate = lastDay;
      if (asOf > lastDay) endDate = lastDay;
      const endStr = endDate.toISOString().split('T')[0];

      const sql = `
        SELECT s.item_type, s.fk_id, MAX(s.sku) AS sku, MAX(s.variant_id) AS variant_id, MAX(s.item_name) AS item_name, MAX(s.unit) AS unit,
          COALESCE(SUM(CASE WHEN s.date < :start THEN (CASE WHEN s.movement_type = 'IN' THEN s.qty ELSE -s.qty END) ELSE 0 END),0) AS opening_qty,
          COALESCE(SUM(CASE WHEN s.date >= :start AND s.date <= :end AND s.movement_type = 'IN' THEN s.qty ELSE 0 END),0) AS in_qty,
          COALESCE(SUM(CASE WHEN s.date >= :start AND s.date <= :end AND s.movement_type = 'OUT' THEN s.qty ELSE 0 END),0) AS out_qty,
          COALESCE(SUM(CASE WHEN s.date < :start THEN (CASE WHEN s.movement_type = 'IN' THEN (COALESCE(s.cost,0) * COALESCE(s.qty,0)) ELSE -(COALESCE(s.cost,0) * COALESCE(s.qty,0)) END) ELSE 0 END),0) AS opening_value,
          COALESCE(SUM(CASE WHEN s.date >= :start AND s.date <= :end AND s.movement_type = 'IN' THEN (COALESCE(s.cost,0) * COALESCE(s.qty,0)) ELSE 0 END),0) AS in_value,
          COALESCE(SUM(CASE WHEN s.date >= :start AND s.date <= :end AND s.movement_type = 'OUT' THEN (COALESCE(s.cost,0) * COALESCE(s.qty,0)) ELSE 0 END),0) AS out_value
        FROM stock_records s
        WHERE s.date <= :end AND s.status = 'ACTIVE' AND s."deletedAt" IS NULL
        GROUP BY s.item_type, s.fk_id
      `;

      const groups = await sequelize.query(sql, { replacements: { start: startStr, end: endStr }, type: sequelize.QueryTypes.SELECT });

      const results = [];
      const monthDate = `${year}-${String(month).padStart(2, '0')}-01`;
      for (const g of groups) {
        const opening_qty = Number(g.opening_qty || 0);
        const in_qty = Number(g.in_qty || 0);
        const out_qty = Number(g.out_qty || 0);
        const closing_qty = opening_qty + in_qty - out_qty;

        const opening_value = Number(g.opening_value || 0);
        const in_value = Number(g.in_value || 0);
        const out_value = Number(g.out_value || 0);
        const closing_value = opening_value + in_value - out_value;

        const payload = {
          month: monthDate,
          item_type: g.item_type,
          fk_id: Number(g.fk_id),
          sku: g.sku || null,
          variant_id: g.variant_id || null,
          item_name: g.item_name || null,
          opening_qty,
          in_qty,
          out_qty,
          closing_qty,
          opening_value,
          in_value,
          out_value,
          closing_value,
          unit: g.unit || null
        };

        const where = { month: monthDate, item_type: payload.item_type, fk_id: payload.fk_id };
        const existing = await StockMonthlySummary.findOne({ where });
        if (existing) {
          await existing.update(payload);
          results.push({ success: true, action: 'updated', id: existing.id, where });
        } else {
          const created = await StockMonthlySummary.create(payload);
          results.push({ success: true, action: 'created', id: created.id, where });
        }
      }

      return res.status(200).json({ success: true, month: monthDate, asOf: endStr, count: results.length, data: results });
    } catch (err) {
      return res.status(500).json({ success: false, message: err.message });
    }
  }
  ,

  // PATCH /stock/monthly-summaries/:id
  update: async (req, res) => {
    try {
      const id = Number(req.params.id);
      if (!id) return res.status(400).json({ success: false, message: 'Invalid id' });
      const payload = req.body || {};
      const row = await StockMonthlySummary.findByPk(id);
      if (!row) return res.status(404).json({ success: false, message: 'Not found' });
      // Prevent changing primary identifying fields in an unsafe way; allow updating numeric totals and metadata
      const allowed = ['opening_qty', 'in_qty', 'out_qty', 'closing_qty', 'opening_value', 'in_value', 'out_value', 'closing_value', 'unit', 'item_name', 'sku', 'variant_id', 'createdBy'];
      const updates = {};
      for (const key of allowed) if (Object.prototype.hasOwnProperty.call(payload, key)) updates[key] = payload[key];
      await row.update(updates);
      return res.status(200).json({ success: true, data: row, message: 'updated' });
    } catch (err) {
      return res.status(500).json({ success: false, message: err.message });
    }
  },

  // POST /stock/monthly-summaries/bulk-upsert  body: { items: [...] }
  bulkUpsert: async (req, res) => {
    try {
      const items = Array.isArray(req.body) ? req.body : (Array.isArray(req.body.items) ? req.body.items : []);
      if (!items.length) return res.status(400).json({ success: false, message: 'items array required' });
      const results = [];
      for (const itRaw of items) {
        const it = { ...itRaw };
        // normalize month if year+month provided
        if (!it.month && it.year && (it.month_number || it.month)) {
          const mn = String(it.month_number || it.month).padStart(2, '0');
          it.month = `${it.year}-${mn}-01`;
        }
        if (!it.month || !it.item_type || (it.fk_id == null)) {
          results.push({ success: false, message: 'month,item_type,fk_id required', payload: it });
          continue;
        }
        const where = { month: it.month, item_type: it.item_type, fk_id: Number(it.fk_id) };
        const existing = await StockMonthlySummary.findOne({ where });
        if (existing) {
          const updates = { ...it };
          // don't overwrite id
          delete updates.id;
          await existing.update(updates);
          results.push({ success: true, action: 'updated', id: existing.id, where });
        } else {
          const created = await StockMonthlySummary.create(it);
          results.push({ success: true, action: 'created', id: created.id, where });
        }
      }
      return res.status(200).json({ success: true, data: results });
    } catch (err) {
      return res.status(500).json({ success: false, message: err.message });
    }
  },

  // API 1: Specific Month Summary - Transaction-based calculation
  // GET /stock/summary/specific-month?month=11&year=2025&scope=all|sku|variant&sku=PROD0001&variant_id=abc123
  getSpecificMonthSummary: async (req, res) => {
    try {
      const { month, year, scope = 'all', sku, variant_id } = req.query;
      const result = await StockRepo.getSpecificMonthSummary({ 
        month: parseInt(month), 
        year: parseInt(year), 
        scope, 
        sku, 
        variant_id 
      });
      if (result.success) return res.status(200).json(result);
      return res.status(400).json(result);
    } catch (err) {
      return res.status(500).json({ success: false, message: err.message });
    }
  },

  // API 2: Cumulative Monthly Summary - Transaction-based calculation
  // GET /stock/summary/cumulative-month?month=11&year=2025&scope=all|sku|variant&sku=PROD0001&variant_id=abc123
  getCumulativeMonthSummary: async (req, res) => {
    try {
      const { month, year, scope = 'all', sku, variant_id } = req.query;
      const result = await StockRepo.getCumulativeMonthSummary({ 
        month: parseInt(month), 
        year: parseInt(year), 
        scope, 
        sku, 
        variant_id 
      });
      if (result.success) return res.status(200).json(result);
      return res.status(400).json(result);
    } catch (err) {
      return res.status(500).json({ success: false, message: err.message });
    }
  },

  // POST /stock/monthly-summaries/trigger-cron
  // Manual trigger for monthly summary cron job
  // Body: { month?, year? } - optional, defaults to previous month
  triggerCronJob: async (req, res) => {
    try {
      const { triggerManualRun } = await import('../tasks/monthlySummaryCron.js');
      
      let { month, year } = req.body || {};
      month = month ? parseInt(month) : null;
      year = year ? parseInt(year) : null;

      const result = await triggerManualRun({ month, year });
      
      if (result.success) {
        return res.status(200).json(result);
      }
      return res.status(400).json(result);
    } catch (err) {
      console.error('triggerCronJob ERROR:', err);
      return res.status(500).json({ success: false, message: err.message });
    }
  }
};

export default StockSummaryController;
