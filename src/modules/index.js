import authUsersModule from './auth-users/index.js';
import catalogModule from './catalog/index.js';
import partnersModule from './partners/index.js';
import inventoryCoreModule from './inventory-core/index.js';
import inventoryTransactionsModule from './inventory-transactions/index.js';
import salesBillingModule from './sales-billing/index.js';
import stockConversionModule from './stock-conversion/index.js';
import reportingPrintModule from './reporting-print/index.js';

/**
 * Central list of business modules composed into the IMS modular monolith.
 *
 * Foundational modules:
 * - auth-users
 * - catalog
 * - partners
 * - inventory-core
 *
 * Optional / domain modules (independently disableable via DISABLED_MODULES or
 * by removing from this array when no active module depends on them):
 * - inventory-transactions
 * - sales-billing
 * - stock-conversion
 * - reporting-print
 */
export const applicationModules = [
  authUsersModule,
  catalogModule,
  partnersModule,
  inventoryCoreModule,
  inventoryTransactionsModule,
  salesBillingModule,
  stockConversionModule,
  reportingPrintModule,
];

export default applicationModules;
