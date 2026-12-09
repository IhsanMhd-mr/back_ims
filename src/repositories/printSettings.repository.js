import { SystemSetting } from '../models/system-setting.model.js';

const PrintSettingsRepo = {
  async getSetting(key) {
    const row = await SystemSetting.findByPk(key);
    return row ? row.get({ plain: true }) : null;
  },

  async getMany(keys = []) {
    const rows = await SystemSetting.findAll({
      where: { setting_key: keys },
    });
    const map = {};
    for (const r of rows) {
      const plain = r.get({ plain: true });
      map[plain.setting_key] = plain;
    }
    return map;
  },

  async upsertSetting(key, value, userId = null) {
    const existing = await SystemSetting.findByPk(key);
    if (existing) {
      await existing.update({
        value,
        updated_by: userId || null,
      });
      return existing.get({ plain: true });
    }
    const created = await SystemSetting.create({
      setting_key: key,
      value,
      updated_by: userId || null,
    });
    return created.get({ plain: true });
  },
};

export default PrintSettingsRepo;
