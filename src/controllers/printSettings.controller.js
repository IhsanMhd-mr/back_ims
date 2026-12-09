import PrintSettingsService from '../services/printSettings.service.js';

const fail = (res, err) =>
  res.status(err?.status || 500).json({
    success: false,
    message: err?.message || 'Print settings operation failed',
    code: err?.code || 'PRINT_SETTINGS_ERROR',
  });

const PrintSettingsController = {
  getConfig: async (req, res) => {
    res.locals.noCache = true;
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    try {
      const data = await PrintSettingsService.getConfig();
      return res.status(200).json({ success: true, data });
    } catch (err) {
      return fail(res, err);
    }
  },

  saveCompanyInfo: async (req, res) => {
    try {
      const data = await PrintSettingsService.saveCompanyInfo(req.body || {}, req.user?.id || null);
      return res.status(200).json({ success: true, message: 'Company information saved', data });
    } catch (err) {
      return fail(res, err);
    }
  },

  savePrintSettings: async (req, res) => {
    try {
      const data = await PrintSettingsService.savePrintSettings(req.body || {}, req.user?.id || null);
      return res.status(200).json({ success: true, message: 'Print settings saved', data });
    } catch (err) {
      return fail(res, err);
    }
  },

  resetConfig: async (req, res) => {
    try {
      const scope = ['company', 'print', 'all'].includes(req.body?.scope) ? req.body.scope : 'all';
      const data = await PrintSettingsService.resetConfig(scope, req.user?.id || null);
      return res.status(200).json({ success: true, message: 'Settings reset to defaults', data });
    } catch (err) {
      return fail(res, err);
    }
  },
};

export default PrintSettingsController;
