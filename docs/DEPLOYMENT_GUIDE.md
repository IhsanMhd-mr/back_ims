# IMS Deployment and Operations Guide

This guide covers environment configuration, startup commands, database migrations, backups, and health verification across the five supported deployment modes.

## 1. Deployment Modes

IMS runs as a single modular monolith (`back_ims/` for the Express/Sequelize API and `frontend-2/` for the React/Vite SPA using `HashRouter`).

| Mode | `IMS_ENV` / `VITE_IMS_ENV` | Frontend | Backend | Database |
| :--- | :--- | :--- | :--- | :--- |
| **1. Local** | `local` | Local Vite (`localhost:5173`) | Local Express (`localhost:3000`) | Local PostgreSQL |
| **2. Cloud DB** | `cloud-db` | Local Vite | Local Express | Hosted PostgreSQL (SSL) |
| **3. Hosted Backend** | `hosted-backend` | Local Vite | Hosted API | Hosted PostgreSQL (SSL) |
| **4. Staging** | `staging` | Hosted SPA | Hosted API | Staging PostgreSQL (SSL) |
| **5. Production** | `production` | Hosted HTTPS SPA | Hosted HTTPS API | Production PostgreSQL (SSL) |

In Modes 2–5, `DATABASE_URL` is required and the backend never falls back to local `DB_HOST` / `DB_NAME` settings.

---

## 2. Environment Setup

Active `.env*` files are ignored by Git. Copy the matching `.example` file before starting a mode locally, or set the same variables in your hosting provider's secret manager.

```powershell
# Backend (from repository root or back_ims/)
Copy-Item back_ims\.env.local.example back_ims\.env.local
Copy-Item back_ims\.env.cloud-db.example back_ims\.env.cloud-db
Copy-Item back_ims\.env.hosted-backend.example back_ims\.env.hosted-backend
Copy-Item back_ims\.env.staging.example back_ims\.env.staging
Copy-Item back_ims\.env.production.example back_ims\.env.production

# Frontend (from repository root or frontend-2/)
Copy-Item frontend-2\.env.local.example frontend-2\.env.local
Copy-Item frontend-2\.env.cloud-db.example frontend-2\.env.cloud-db
Copy-Item frontend-2\.env.hosted-backend.example frontend-2\.env.hosted-backend
Copy-Item frontend-2\.env.staging.example frontend-2\.env.staging
Copy-Item frontend-2\.env.production.example frontend-2\.env.production
```

Never place database passwords, `JWT_SECRET`, or provider deploy hooks in `VITE_*` variables.

### Topology Verification & Environment Selector
- **`BACKEND_LOCATION`** (`local` | `hosted`): Declares physical backend infrastructure location. `back_ims/src/config/env.js` resolves `backendLocation` using: (1) explicit `BACKEND_LOCATION`, (2) loopback `HOST` (`127.0.0.1` / `localhost` / `::1`), or (3) `'unverified'`. `PUBLIC_API_URL` and request `Host` / `X-Forwarded-Host` headers are never used to infer physical location.
- **`databaseLocation`**: Independently resolved from `DATABASE_URL` / `DB_HOST` (`local` vs `hosted`) and reported in `/health/live` and `/health/ready` (`topology.backendLocation`, `topology.databaseLocation`).
- **`VITE_ALLOW_ENV_SELECTOR`**: Controls `<EnvironmentSelector />` (`frontend-2/src/components/environment-selector/`) in the header and login page. It separates **Currently Active** runtime status from **Selected Target** restart/deployment instructions, never rewrites runtime API URLs in `localStorage`, and locks automatically if either frontend or backend identifies as `production`.

---

## 3. Running and Building Each Mode

### Mode 1 — Local Development
```powershell
npm --prefix back_ims run config:validate:local
npm --prefix back_ims run db:migrate
npm --prefix back_ims run dev:local
npm --prefix frontend-2 run dev:local
```

### Mode 2 — Local App with Cloud PostgreSQL
```powershell
npm --prefix back_ims run config:validate:cloud-db
node back_ims/src/scripts/run-mode.js cloud-db migrate-status
node back_ims/src/scripts/run-mode.js cloud-db migrate-up
npm --prefix back_ims run dev:cloud-db
npm --prefix frontend-2 run dev:cloud-db
```

### Mode 3 — Local Frontend with Hosted Backend
```powershell
# Hosted backend instance:
npm --prefix back_ims run config:validate:hosted-backend
npm --prefix back_ims run start:hosted-backend

# Local frontend workstation:
npm --prefix frontend-2 run config:validate:hosted-backend
npm --prefix frontend-2 run dev:hosted-backend
```

### Mode 4 — Staging
```powershell
npm --prefix back_ims run config:validate:staging
node back_ims/src/scripts/run-mode.js staging migrate-up
npm --prefix back_ims run start:staging

npm --prefix frontend-2 run config:validate:staging
npm --prefix frontend-2 run build:staging
```

### Mode 5 — Production
```powershell
# 1. Validate backend and frontend configuration
npm --prefix back_ims run config:validate:production
npm --prefix frontend-2 run config:validate:production

# 2. Take and verify a database backup (see Section 4), then apply migrations
npm --prefix back_ims run db:migrate:production

# 3. Start backend and build static frontend assets
npm --prefix back_ims run start:production
npm --prefix frontend-2 run build:production

# 4. Verify live endpoints
npm --prefix back_ims run verify:production-readiness -- --api-url https://api-ims.example.com --frontend-url https://ims.example.com/frontend-2/
```

Optional modules can be disabled in any environment via `DISABLED_MODULES=stock-conversion` (backend) and `VITE_DISABLED_MODULES=stock-conversion` (frontend).

---

## 4. Migrations, Backups, and Recovery

### Migration Checks
```powershell
npm --prefix back_ims run db:migrate:status
```
- `AUTO_SYNC_DB` is forced `false` in `production`.
- Running `db:migrate` against `IMS_ENV=production` without `--confirm-production` (or `CONFIRM_PRODUCTION_MIGRATION=YES`) exits before opening a database connection.
- `seed.js` and `reset-and-seed.js` refuse to run outside `IMS_ENV=local`.

### Taking a Backup
Before running staging or production migrations, create a custom-format PostgreSQL dump (and/or a managed cloud branch snapshot):
```bash
pg_dump "$DATABASE_URL" \
  --format=custom \
  --no-owner \
  --no-privileges \
  --file="ims_backup_$(date -u +%Y%m%dT%H%M%SZ).dump"

pg_restore --list "ims_backup_YYYYMMDDTHHMMSSZ.dump" | head -n 30
```

### Restoring from Backup
Restore into an isolated recovery database first, verify schema status, and only then switch application traffic:
```bash
pg_restore \
  --dbname="$RECOVERY_DATABASE_URL" \
  --no-owner \
  --no-privileges \
  --clean \
  --if-exists \
  "ims_backup_YYYYMMDDTHHMMSSZ.dump"

DATABASE_URL="$RECOVERY_DATABASE_URL" IMS_ENV=staging node back_ims/src/scripts/db-migrate.js status
```

---

## 5. Health Probes and Shutdown

- `GET /health/live` — Process liveness check (`200 LIVE`, `503 SHUTTING_DOWN`).
- `GET /health/ready` — Readiness probe verifying config validity, PostgreSQL `SELECT 1` connectivity, core schema presence, and module initialization (`200 READY` or `503 NOT_READY`). Point load balancer health checks here.
- On `SIGTERM` / `SIGINT`, the server marks `/health/ready` as `503`, stops scheduled jobs, drains open HTTP requests, and closes the Sequelize connection pool before exiting.
