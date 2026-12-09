import customerRouter from '../../routes/customer.router.js';
import vendorRouter from '../../routes/vendor.router.js';
import CustomerRepo from '../../repositories/customer.repository.js';
import VendorRepo from '../../repositories/vendor.repository.js';

export const partnersModule = {
  name: 'partners',
  foundational: true,
  dependsOn: [],

  async initialize() {
    return {
      getCustomerById: (id) => CustomerRepo.getById(id),
      getVendorById: (id) => VendorRepo.getById(id),
    };
  },

  registerRoutes(app) {
    app.use('/customer', customerRouter);
    app.use('/vendor', vendorRouter);
  },
};

export default partnersModule;
