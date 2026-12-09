import config from '../../config/env.js';
import printTemplateRouter from '../../routes/printTemplate.router.js';
import initMonthlySummaryCron, { stopMonthlySummaryCron } from '../../tasks/monthlySummaryCron.js';

export const reportingPrintModule = {
  name: 'reporting-print',
  foundational: false,
  dependsOn: ['inventory-core'],

  async initialize() {
    return {
      startScheduledJobs() {
        if (config.modules.enableCronJobs) {
          initMonthlySummaryCron();
        }
      },
      stopScheduledJobs() {
        stopMonthlySummaryCron();
      },
    };
  },

  registerRoutes(app) {
    app.use('/print', printTemplateRouter);
  },
};

export default reportingPrintModule;
