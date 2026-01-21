#!/usr/bin/env node
import fs from 'fs/promises';
import { Client } from 'pg';
import dotenv from 'dotenv';

dotenv.config();

// Usage: node db/run-migration.js --file db/migrations/20260117-add-username.sql
// Or set MIGRATION_FILE env var to the path

const argv = process.argv.slice(2);
let fileArg = null;
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--file' && argv[i+1]) {
    fileArg = argv[i+1];
    break;
  }
}

const migrationFile = process.env.MIGRATION_FILE || fileArg || 'db/migrations/20260117-add-username.sql';

async function run() {
  try {
    const sql = await fs.readFile(migrationFile, 'utf8');

    const client = new Client({
      user: process.env.DB_USER,
      host: process.env.DB_HOST,
      database: process.env.DB_NAME,
      password: process.env.DB_PASS,
      port: process.env.DB_PORT ? Number(process.env.DB_PORT) : undefined,
    });

    await client.connect();
    console.log(`Connected to DB. Running migration: ${migrationFile}`);

    // Execute the SQL file content. If the file contains multiple statements
    // this will run them as a single query; for complex migrations consider
    // splitting or using a migration runner.
    await client.query(sql);
    console.log('Migration SQL executed successfully.');

    await client.end();
    process.exit(0);
  } catch (err) {
    console.error('Migration failed:', err.message || err);
    process.exit(1);
  }
}

run();
