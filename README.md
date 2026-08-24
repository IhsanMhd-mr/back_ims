# back_ims — IMS Backend API

Express 5 + Sequelize 6 + PostgreSQL REST API for the IMS inventory management system. Serves the `frontend-2` SPA on port **3000**.

> **IMS is a partially-implemented, actively-developed system — not yet an MVP.** Some capabilities are unfinished, some were deliberately switched off, and some code is left over from earlier schema migrations. Before treating anything as broken, read `ims/docs/AI_REFERENCE.md`, which carries a per-feature status matrix. **Do not delete unused code without asking** — much of it is stalled work in progress.

The service manages an **append-oriented stock ledger**: every inventory movement is a row in `stock_records` carrying a positive quantity and a direction (`IN`/`OUT`). On-hand quantities and monthly reports are *derived* from that ledger rather than stored as mutable counters. Around it sit a product/material catalogue, a draft-and-approve pipeline for goods movement (receipt, returns, wastage, adjustments), billing, and template-driven conversion/production.

---

## Stack

| | |
|---|---|
| Runtime | Node.js, ES modules (`"type": "module"`) |
| Framework | Express ^5.1.0 |
| ORM | Sequelize ^6.37.7 |
| Database | PostgreSQL (`pg` ^8.16.3) |
| Auth libs | `bcrypt` ^6.0.0, `jsonwebtoken` ^9.0.2 — **present but not enforced on any route** |
| Other | `cors`, `dotenv`, `multer`, `exceljs`, `validator` |
| Dev | `nodemon` ^3.1.10 |

---

## Prerequisites

- Node.js with ES module support
- PostgreSQL, running, with the target database already created
- A `.env` file (git-ignored)

---

## Setup

```bash
npm install
cp .env.example .env     # then extend it — the example is incomplete, see below
npm run dev
```

On first start, `sequelize.sync({ force: false })` creates every table from the models. **No migration step is required.** Optionally seed with `npm run seed`.

### Environment variables

Every variable actually read by the code. Never commit values.

| Variable | Purpose |
|---|---|
| `DB_NAME`, `DB_USER`, `DB_PASS`, `DB_HOST`, `DB_PORT` | Postgres connection |
| `DATABASE_URL` | Full connection string. **Takes precedence** over the `DB_*` variables when set |
| `PORT` | HTTP port (default 3000) |
| `NODE_ENV` | `production` widens CORS to any `*.github.io`; `development` includes error text in 500 responses |
| `ALLOWED_ORIGINS` | Comma-separated CORS allowlist |
| `SECRET` | JWT signing key |
| `JWT_SECRET` | JWT verification key — used only by the unmounted auth middleware |
| `ENABLE_CRON_JOBS` | Set to `false` to skip the monthly-summary scheduler |
| `LOG_SQL` | `true` prints full SQL |
| `USE_REDIS`, `REDIS_URL` | Read, but the cache hard-codes in-memory mode |

> `.env.example` omits every `DB_*` variable, `SECRET`, `JWT_SECRET`, `ENABLE_CRON_JOBS`, `LOG_SQL`, `USE_REDIS` and `REDIS_URL`, and lists `DEV_FRONTEND_ORIGINS`, which no source file reads.

---

## npm scripts

| Script | Does | Status |
|---|---|---|
| `npm start` | `node src/app.js` | works |
| `npm run dev` | `nodemon src/app.js` | works |
| `npm run seed` | `node src/scripts/seed.js` | works |
| `npm run bulk` | `node src/scripts/bulk-upload.js` | works |
| `npm run diagnose` | `node db/diagnose-performance.js` | works |
| `npm run migrate:sql` | `node db/run-migrations.js` | **fails** — SQL file missing |
| `npm run migrate:drop-discount` | `node db/run-drop-discount.js` | **fails** — SQL file missing |
| `npm run seed:bills` | `node db/run-seed-bills.js` | **fails** — SQL file missing |
| `npm run migrate:performance` | `node db/run-performance-migration.js` | **fails** — SQL file missing |

> The four failing scripts reference `.sql` files that do not exist anywhere in the repository. `.gitignore` contains a blanket `*.sql` rule, so they were never committed and are **not recoverable from history**. Schema is managed by `sequelize.sync()` at boot instead — which means a populated database currently cannot be evolved. Status: `PARTIALLY IMPLEMENTED`.

---

## Folder structure

```
back_ims/
├── README.md
├── package.json
├── verify-conversion.js          standalone conversion verification helper
│
├── src/
│   ├── app.js                    entry point: CORS, middleware, router mounting, error handler
│   ├── config/
│   │   ├── db.js                 Sequelize instance, pool (max 10 / min 2), query logger
│   │   └── config.multer.js      in-memory upload config
│   ├── routes/          (13)     route tables — one per resource
│   ├── controllers/     (15)     HTTP layer: validation, status codes, response envelope
│   ├── repositories/    (13)     Sequelize queries, transactions, raw SQL
│   ├── services/         (6)     partially-applied business layer (see note below)
│   │   ├── excel/                createExcelFile helper + its README (no caller)
│   │   └── readme stock summarry.txt   accurate notes on the bulk current-value algorithm
│   ├── models/          (16)     Sequelize definitions + associations.js
│   ├── middlewares/      (5)     request logger, id displayer, cache, error logger, auth*
│   ├── tasks/                    monthlySummaryCron.js — the only scheduled job
│   ├── utils/                    cache.js (in-memory/Redis), logger.js
│   ├── scripts/          (8)     seeding and one-off migration helpers
│   └── postman/                  API collections (reference copies)
│
├── db/
│   ├── diagnose-performance.js   works
│   ├── run-*.js          (5)     migration runners — all currently broken
│   └── migrations/       (2)     historical vendor-split migrations (CommonJS, unrunnable)
│
├── scripts/              (9)     seeding/verification helpers, none wired to npm
│
└── docs/
    ├── postman/          (3)     Postman collections
    └── archive/         (13)     superseded documentation — do not treat as current
```

`*` `auth.middleware.js` exists but is imported by nothing.

The `services/` layer is applied **inconsistently** — most controllers call repositories directly. See `ims/docs/BE/ARCHITECTURE.md` §1 for which services are actually reached.

---

## Request lifecycle

```
HTTP request
    ↓
cors + manual CORS headers        src/app.js
    ↓
express.json → requestLogger → idDisplayer     assigns traceId, X-Request-Id
    ↓
cacheMiddleware                   GET only, 60 s TTL, no invalidation
    ↓
Router                            src/routes/*.js
    ↓
Controller                        validation, status codes
    ↓
Repository                        Sequelize / raw SQL / transactions
    ↓
Model → PostgreSQL
    ↓
errorLogger → global error handler    always responds 500
```

Repositories return `{ success, data?, message? }`; controllers map that to HTTP. List endpoints add `meta: { total, page, limit, pages }`.

---

## API surface

13 routers, **130 endpoints**. All public — no authentication is enforced anywhere.

| Base path | Purpose | Endpoints |
|---|---|---|
| `/stock` | Ledger, lookups, summaries, current values | 38 |
| `/inventory-transaction` | Draft-and-approve pipeline | 13 |
| `/product` | Product catalogue | 13 |
| `/material` | Material catalogue | 13 |
| `/conversion` | Conversion templates and execution | 9 |
| `/users` | User CRUD, register, login | 8 |
| `/bills` | Billing | 7 |
| `/customer` | Customers | 7 |
| `/vendor` | Vendors | 7 |
| `/sales` | **Alias of `/bills`** — same controller | 5 |
| `/production` | Batch production planning | 4 |
| `/stock-current` | Derived on-hand values | 3 |
| `/print` | Print template files | 3 |

Full tables: `ims/docs/BE/API_REFERENCE.md`. Postman collections: `docs/postman/`.

---

## Core flows

**Inventory transaction approval** — `POST /inventory-transaction/create` records a `DRAFT`; `PATCH /approve/:id` maps the type (GRN / customer return / vendor return / wastage / adjustment) to a movement and source, writes the ledger rows, and refreshes current values. Nothing reaches the ledger before approval.

**Direct stock entry** — `POST /stock/add` and `/stock/bulk` write immediately with no approval. `bulk` normalises several payload shapes and **overrides `source`** based on `item_type`.

**Sale → bill** — `POST /sales/add` (≡ `POST /bills/add`) creates a `Bill` plus `ItemSale` lines at status `PENDING`. `PATCH /bills/status_handle/:id/:status` moves it to `COMPLETED` or `REJECTED`.

**Conversion / production** — `POST /conversion/execute` consumes inputs FIFO and produces outputs, both tagged `source: PRODUCTION` under a shared `batch_number`. `POST /production/calculate` + `/execute` do the same for several templates at once, behind a feasibility check.

**Current values & summaries** — every stock write refreshes `stock_current_values` (a derived cache). A scheduler polls hourly and, on the 1st at 02:00, writes per-item monthly opening/in/out/closing rows.

> **Completing a bill does not deduct stock.** This is `DELIBERATELY DISABLED`, not unfinished: the feature worked (added `ae29462`, 2025-12-06) and was commented out on 2026-01-05 during a performance pass (`221dbd1`, `src/controllers/bill.controller.js:179`). The reason is unrecorded. Sales are recorded financially but never leave the ledger — see `ims/docs/KNOWN_ISSUES.md` D1.

---

## Database and migrations

Schema is created and updated by `sequelize.sync({ force: false })` at every boot. `alter` is disabled, so **new columns on existing tables are not added automatically** — a fresh database gets them, an existing one does not.

The `db/` migration runners do not work (missing SQL files, wrong import paths, CommonJS in an ESM package). Details in `ims/docs/BE/OPERATIONS.md` §5.

---

## Further documentation

Canonical docs live in the parent workspace at `ims/docs/BE/`:

| Document | Contents |
|---|---|
| `AI_REFERENCE.md` | **Read first before changing code** |
| `DATA_MODEL.md` | Models, tables, verbatim enums, real vs. polymorphic references |
| `ARCHITECTURE.md` | Layering, bootstrap, middleware, caching, scheduling |
| `API_REFERENCE.md` | All 130 endpoints |
| `BUSINESS_FLOWS.md` | The 7 flows, traced end to end |
| `AUTH_AND_SECURITY.md` | The actual security state |
| `OPERATIONS.md` | Scripts, env vars, migrations, cron |

Also `ims/docs/KNOWN_ISSUES.md` and `ims/docs/DOMAIN/` (business overview, flows, lifecycles).

`docs/archive/` in this repository holds superseded documentation retained for history — it describes lowercase enums and an eight-value stock status that the code does not use. Do not implement against it.
