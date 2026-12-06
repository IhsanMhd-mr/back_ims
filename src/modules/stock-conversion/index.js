import { ConversionTemplate } from '../../models/conversion-template.model.js';
import { ConversionRecord } from '../../models/conversion-record.model.js';
import { createConversionService } from './conversion.service.js';
import { createConversionRouter, createProductionAliasRouter } from './conversion.routes.js';

let associationsInitialized = false;

/**
 * Self-contained optional Stock Conversion & Production module.
 *
 * Depends ONLY on public interfaces of foundational modules (`catalog` and
 * `inventory-core`). Disabling or removing this module from `modules/index.js`
 * (or setting `DISABLED_MODULES=stock-conversion`) leaves all other modules,
 * models, associations, and routes functioning without side effects.
 */
export const stockConversionModule = {
  name: 'stock-conversion',
  foundational: false,
  dependsOn: ['catalog', 'inventory-core'],

  async initialize(context) {
    if (!associationsInitialized) {
      if (!ConversionRecord.associations?.template) {
        ConversionRecord.belongsTo(ConversionTemplate, {
          foreignKey: 'template_id',
          as: 'template',
        });
      }
      if (!ConversionTemplate.associations?.records) {
        ConversionTemplate.hasMany(ConversionRecord, {
          foreignKey: 'template_id',
          as: 'records',
        });
      }
      associationsInitialized = true;
    }

    const catalogApi = context.getService('catalog');
    const inventoryCoreApi = context.getService('inventory-core');

    return createConversionService({
      sequelize: context.sequelize,
      catalogApi,
      inventoryCoreApi,
    });
  },

  registerRoutes(app, context) {
    const conversionService = context.getService('stock-conversion');
    app.use('/conversion', createConversionRouter(conversionService));
    app.use('/production', createProductionAliasRouter(conversionService));
  },
};

export default stockConversionModule;
