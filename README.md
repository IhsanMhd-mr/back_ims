# back_ims — IMS Backend API

Express 5 + Sequelize 6 + PostgreSQL modular monolith REST API for the IMS inventory management system. Serves the `frontend-2` SPA (default port **3000**) across five deployment modes (`local`, `cloud-db`, `hosted-backend`, `staging`, `production`).

> Before changing domain logic or removing unused code, read `../docs/AI_REFERENCE.md` and `../docs/BE/AI_REFERENCE.md`.

The service manages an **append-only stock ledger**: every inventory movement is a row in `stock_records` carrying a positive `qty` and a `movement_type` (`IN`/`OUT`), while batch-level consumption is tracked in `stock_batch_allocations` (`FIFO_BATCH`, `EXPLICIT_BATCH`, `UNMATCHED`). Aggregate stock (`Owned = IN - OUT`) may go negative when oversold or adjusted downward, and `stock_current_values` / `stock_monthly_summaries` are derived from the ledger.

---

## Stack

| | |
|---|---|
| Runtime | Node.js, ES modules (`"type": "module"`) |
| Framework | Express ^5.1.0 |
| ORM | Sequelize ^6.37.7 + PostgreSQL (`pg` ^8.16.3) |
| Auth & RBAC | `bcrypt` ^6.0.0, `jsonwebtoken` ^9.0.2 (`HS256` JWT + 3-tier RBAC: `USER`, `ADMIN`, `SUPER_ADMIN`) |
| Other | `cors`, `dotenv`, `multer`, `exceljs`, `validator` |

---

## Quick Start (Local Mode)

```powershell
npm install
Copy-Item .env.local.example .env.local   # set DB_* / DATABASE_URL and JWT_SECRET
npm run config:validate:local
npm run db:migrate
npm run dev:local
```

For Modes 2–5 (`cloud-db`, `hosted-backend`, `staging`, `production`), backups, and production migration gates, see [docs/DEPLOYMENT_GUIDE.md](docs/DEPLOYMENT_GUIDE.md).

---

## Key npm Scripts

| Script | Purpose |
|---|---|
| `npm run dev` / `npm run dev:local` | Start local development server (`nodemon`) |
| `npm run dev:cloud-db` | Run local API against hosted cloud PostgreSQL |
| `npm run start:<mode>` | Start server in `local`, `cloud-db`, `hosted-backend`, `staging`, or `production` |
| `npm run config:validate[:<mode>]` | Validate environment variables, CORS origins, SSL, and `JWT_SECRET` |
| `npm run db:migrate` / `db:migrate:status` | Run or inspect idempotent schema migrations (`src/scripts/db-migrate.js`) |
| `npm run db:migrate:production` | Apply production migrations (requires `--confirm-production`) |
| `npm run verify:deployment` | Verify health/readiness probes, topology, CORS, and auth protection |
| `npm run seed` | Seed sample local data (blocked outside `IMS_ENV=local`) |

---

## Key Environment Variables (`src/config/env.js`)

| Variable | Purpose |
|---|---|
| `IMS_ENV` | `local` \| `cloud-db` \| `hosted-backend` \| `staging` \| `production` |
| `BACKEND_LOCATION` | Physical backend location (`local` \| `hosted`); falls back to loopback `HOST`, else `'unverified'` |
| `DATABASE_URL` | PostgreSQL connection URL (required in all non-local modes; non-local modes never load `.env`) |
| `DB_NAME`, `DB_USER`, `DB_PASS`, `DB_HOST`, `DB_PORT` | Discrete local PostgreSQL credentials (`local` mode only) |
| `DB_SSL`, `DB_SSL_REJECT_UNAUTHORIZED` | Cloud PostgreSQL SSL settings |
| `ALLOWED_ORIGINS` | Comma-separated exact frontend origins allowed by CORS |
| `JWT_SECRET`, `JWT_EXPIRES_IN_SECONDS` | `HS256` JWT secret (>= 32 chars in staging/production) and token lifetime |
| `DISABLED_MODULES` | Optional comma-separated modules to disable (e.g., `stock-conversion`) |

---

## Architecture Overview

```
src/
├── app.js                  Express bootstrap, security headers, CORS, module mounting, graceful shutdown
├── config/
│   ├── env.js              5-mode config loader, validation, and trusted topology resolver
│   └── db.js               Sequelize pool, SSL config, query timing logger
├── core/
│   ├── health.routes.js    /health, /health/live, /health/ready (with backend/DB topology)
│   └── moduleRegistry.js   8-module monolith registry (`auth-users`, `catalog`, `stock-conversion`, …)
├── modules/                Module descriptors (`src/modules/*/index.js`)
├── middlewares/            JWT + 3-tier RBAC (`auth.middleware.js`), rate-limit/HTTPS (`security.middleware.js`), auth-scoped GET cache (`cache.middleware.js`)
├── routes/                 Express routers
├── controllers/            HTTP request/response layer
├── services/               `billLifecycle`, `stockMovement`, `user`, `stockCurrent`, `stockSummary`
├── repositories/           Sequelize queries & transactions
├── models/                 Sequelize models (`Stock`, `StockBatchAllocation`, `Bill`, `BillAllocation`, …)
└── scripts/                `db-migrate.js`, `run-mode.js`, `validate-config.js`, `verify-deployment.js`
```

---

## Documentation

- [docs/DEPLOYMENT_GUIDE.md](docs/DEPLOYMENT_GUIDE.md) — Five-mode setup, migrations, backups, and health verification
- `../docs/AI_REFERENCE.md` — System-wide feature status matrix
- `../docs/BE/` — Detailed backend architecture, data model, API reference, auth/security, and operations
