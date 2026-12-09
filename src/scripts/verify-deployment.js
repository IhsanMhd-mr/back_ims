#!/usr/bin/env node
import config, { buildBackendConfig } from '../config/env.js';

const args = process.argv.slice(2);
const apiArgIdx = args.indexOf('--api-url');
const feArgIdx = args.indexOf('--frontend-url');
const checkProdChecklist = args.includes('--production-checklist');

const apiUrl = (
  (apiArgIdx >= 0 && args[apiArgIdx + 1]) ||
  process.env.VERIFY_API_URL ||
  config.server.publicBaseUrl ||
  `http://localhost:${config.server.port}`
).replace(/\/+$/, '');

const frontendUrl =
  (feArgIdx >= 0 && args[feArgIdx + 1]) ||
  process.env.VERIFY_FRONTEND_URL ||
  '';

const results = [];
const record = (name, passed, detail) => {
  results.push({ name, passed, detail });
  const tag = passed ? 'PASS' : 'FAIL';
  console.log(`[${tag}] ${name} — ${detail}`);
};

async function run() {
  console.log('==============================================================');
  console.log(' IMS DEPLOYMENT & HEALTH VERIFICATION');
  console.log(` Target API URL      : ${apiUrl}`);
  if (frontendUrl) console.log(` Target Frontend URL : ${frontendUrl}`);
  console.log(` Active IMS_ENV      : ${config.env.mode}`);
  console.log('==============================================================');

  // 1. Static Configuration Validation
  record(
    'Backend configuration validation',
    config.validation.valid,
    config.validation.valid
      ? `mode=${config.env.mode}, db=${config.db.maskedTarget}`
      : config.validation.errors.join('; '),
  );

  if (checkProdChecklist) {
    const prodSim = buildBackendConfig(process.env);
    const isProdMode = prodSim.env.mode === 'production';
    record('Production mode selected (IMS_ENV=production)', isProdMode, `IMS_ENV=${prodSim.env.mode}`);
    record('Production HTTPS enforcement enabled', prodSim.server.enforceHttps === true, `enforceHttps=${prodSim.server.enforceHttps}`);
    record('Production DB SSL enabled', prodSim.db.ssl === true, `db.ssl=${prodSim.db.ssl}`);
    record('Production auto-sync disabled', prodSim.db.autoSync === false, `db.autoSync=${prodSim.db.autoSync}`);
    record('Production JWT authentication required', prodSim.auth.authRequired === true, `authRequired=${prodSim.auth.authRequired}`);
  }

  // 2. Backend Liveness Check
  try {
    const liveRes = await fetch(`${apiUrl}/health/live`);
    const liveBody = await liveRes.json().catch(() => ({}));
    record(
      'Backend liveness (/health/live)',
      liveRes.status === 200 && liveBody.status === 'LIVE',
      `status=${liveRes.status}, env=${liveBody.environment || 'unknown'}, uptime=${liveBody.uptimeSeconds ?? '?'}s`,
    );

    // Verify security headers on HTTP response
    const hasNoSniff = liveRes.headers.get('x-content-type-options') === 'nosniff';
    const hasDenyFrame = liveRes.headers.get('x-frame-options') === 'DENY';
    record(
      'HTTP security headers',
      hasNoSniff && hasDenyFrame,
      `X-Content-Type-Options=${liveRes.headers.get('x-content-type-options')}, X-Frame-Options=${liveRes.headers.get('x-frame-options')}`,
    );
  } catch (err) {
    record('Backend liveness (/health/live)', false, err.message);
  }

  // 3. Backend Readiness, DB Connectivity, Migration Status & Module Registration
  try {
    const readyRes = await fetch(`${apiUrl}/health/ready`);
    const readyBody = await readyRes.json().catch(() => ({}));
    record(
      'Backend readiness (/health/ready)',
      readyRes.status === 200 && readyBody.status === 'READY',
      `http=${readyRes.status}, status=${readyBody.status}`,
    );
    record(
      'Database connectivity check',
      Boolean(readyBody.checks?.database?.connected),
      `connected=${readyBody.checks?.database?.connected}, latency=${readyBody.checks?.database?.latencyMs ?? '?'}ms`,
    );
    record(
      'Database schema & migration readiness',
      Boolean(readyBody.checks?.migrations?.schemaReady),
      `schemaReady=${readyBody.checks?.migrations?.schemaReady}, tracked=${readyBody.checks?.migrations?.appliedCount ?? 0}/${readyBody.checks?.migrations?.totalDefined ?? 0}`,
    );
    record(
      'Module registry initialization',
      Boolean(readyBody.checks?.modules?.initialized),
      `enabled=${readyBody.checks?.modules?.enabledCount ?? 0}, disabled=${readyBody.checks?.modules?.disabledCount ?? 0}`,
    );
    // Ensure sensitive DB credentials are never leaked in /health/ready
    const serialized = JSON.stringify(readyBody);
    const leaksSensitive = /password|postgres:\/\/|postgresql:\/\/|jwt_secret/i.test(serialized);
    record(
      'Health endpoint secret redaction',
      !leaksSensitive,
      leaksSensitive ? 'Sensitive string detected in health payload!' : 'No credentials or connection strings exposed',
    );
  } catch (err) {
    record('Backend readiness (/health/ready)', false, err.message);
  }

  // 4. Protected Route JWT Enforcement Check
  try {
    const unauthRes = await fetch(`${apiUrl}/product/getAll`);
    record(
      'Protected route rejects unauthenticated access',
      unauthRes.status === 401,
      `GET /product/getAll without token returned ${unauthRes.status}`,
    );
  } catch (err) {
    record('Protected route rejects unauthenticated access', false, err.message);
  }

  // 5. Optional Frontend Availability Check
  if (frontendUrl) {
    try {
      const feRes = await fetch(frontendUrl);
      const html = await feRes.text();
      record(
        'Frontend availability check',
        feRes.status === 200 && html.includes('root'),
        `GET ${frontendUrl} returned ${feRes.status}`,
      );
    } catch (err) {
      record('Frontend availability check', false, err.message);
    }
  }

  const failed = results.filter((r) => !r.passed);
  console.log('==============================================================');
  console.log(` SUMMARY: ${results.length - failed.length}/${results.length} checks passed`);
  console.log('==============================================================');
  process.exit(failed.length === 0 ? 0 : 1);
}

run();
