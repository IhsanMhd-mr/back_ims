#!/usr/bin/env node
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const backendRoot = path.resolve(__dirname, '../..');

const [mode = 'local', target = 'start', ...extraArgs] = process.argv.slice(2);

const env = {
  ...process.env,
  IMS_ENV: mode,
  ...(mode === 'staging' || mode === 'production' ? { NODE_ENV: 'production' } : {}),
};

let cmd = process.execPath;
let cmdArgs = ['src/app.js', ...extraArgs];

if (target === 'dev') {
  const nodemonBin = path.join(backendRoot, 'node_modules', 'nodemon', 'bin', 'nodemon.js');
  cmdArgs = [nodemonBin, 'src/app.js', ...extraArgs];
} else if (target === 'validate') {
  cmdArgs = ['src/scripts/validate-config.js', ...extraArgs];
} else if (target === 'migrate-status') {
  cmdArgs = ['src/scripts/db-migrate.js', 'status', ...extraArgs];
} else if (target === 'migrate-up') {
  cmdArgs = ['src/scripts/db-migrate.js', 'up', ...extraArgs];
} else if (target === 'verify') {
  cmdArgs = ['src/scripts/verify-deployment.js', ...extraArgs];
}

const child = spawn(cmd, cmdArgs, {
  cwd: backendRoot,
  env,
  stdio: 'inherit',
});

child.on('exit', (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 0);
});
