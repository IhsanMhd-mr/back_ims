let associationsInitialized = false;
let routeFactories = null;

/**
 * Self-contained optional Stock Conversion & Production module.
 *
 * Depends ONLY on public interfaces of foundational modules (`catalog` and
 * `inventory-core`). Models, services, and routers are imported lazily inside
 * `initialize()` so setting `DISABLED_MODULES=stock-conversion` avoids
 * registering conversion models or creating conversion tables on fresh DBs.
 */
export const stockConversionModule = {
  name: 'stock-conversion',
  foundational: false,
  dependsOn: ['auth-users', 'catalog', 'inventory-core'],

  async initialize(context) {
    const [
      { ConversionTemplate },
      { ConversionRecord },
      { createConversionService },
      routesMod,
    ] = await Promise.all([
      import('../../models/conversion-template.model.js'),
      import('../../models/conversion-record.model.js'),
      import('./conversion.service.js'),
      import('./conversion.routes.js'),
    ]);
    routeFactories = routesMod;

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

    const authUsersApi = context.getService('auth-users');
    const catalogApi = context.getService('catalog');
    const inventoryCoreApi = context.getService('inventory-core');

    return createConversionService({
      sequelize: context.sequelize,
      authUsersApi,
      catalogApi,
      inventoryCoreApi,
    });
  },

  registerRoutes(app, context) {
    const conversionService = context.getService('stock-conversion');
    app.use('/conversion', routeFactories.createConversionRouter(conversionService));
    app.use('/production', routeFactories.createProductionAliasRouter(conversionService));
  },
};

export default stockConversionModule;
