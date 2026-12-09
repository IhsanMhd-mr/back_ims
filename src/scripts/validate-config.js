#!/usr/bin/env node
import config, { assertValidBackendConfig } from '../config/env.js';

try {
  assertValidBackendConfig(config);
  console.log('==============================================================');
  console.log(' IMS BACKEND CONFIGURATION VALIDATION: PASSED');
  console.log('==============================================================');
  console.log(` Mode (IMS_ENV)      : ${config.env.mode}`);
  console.log(` Node Env (NODE_ENV) : ${config.env.nodeEnv}`);
  console.log(` Port                : ${config.server.port}`);
  console.log(` Database Target     : ${config.db.maskedTarget}`);
  console.log(` Auto-Sync DB        : ${config.db.autoSync}`);
  console.log(` Auth Required       : ${config.auth.authRequired}`);
  console.log(` Enforce HTTPS       : ${config.server.enforceHttps}`);
  console.log(` Allowed Origins     : ${config.cors.allowedOrigins.join(', ')}`);
  console.log(` Disabled Modules    : ${config.modules.disabledModules.join(', ') || '(none)'}`);
  if (config.validation.warnings.length > 0) {
    console.log(' Warnings:');
    for (const w of config.validation.warnings) {
      console.log(`   - ${w}`);
    }
  }
  process.exit(0);
} catch (err) {
  console.error('==============================================================');
  console.error(' IMS BACKEND CONFIGURATION VALIDATION: FAILED');
  console.error('==============================================================');
  console.error(err.message);
  process.exit(1);
}
