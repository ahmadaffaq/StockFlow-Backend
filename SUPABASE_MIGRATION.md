# MongoDB to Supabase migration

The backend now stores everything in Supabase Postgres. The Express routes, request/response shapes, JWT/cookie auth and tenant model are unchanged; only the data layer underneath moved.

## What changed

| Area | Before | Now |
| --- | --- | --- |
| Database | MongoDB via Mongoose | Postgres via `pg` (`db/pool.js`, `db/orm.js`) |
| Schema | Mongoose schemas | `supabase/migrations/*.sql` (+ `models/*.js` field maps) |
| Config | `MONGO_URI` / `MONGODB_URI` | `DATABASE_URL` (aliases: `SUPABASE_DB_URL`, `POSTGRES_URL`) |
| Ids | 24-char ObjectIds | UUIDs (still exposed as `_id`) |
| Embedded arrays | sub-documents | `jsonb` columns on the parent row (sale items, refunds, warranty claims, payment parts, PO items, journal lines) |
| Tenant isolation | Mongoose plugin | same rule enforced in `db/orm.js`, plus a `tenant_id` foreign key on every table |
| Transactions | Mongo sessions | Postgres transactions; `db.startSession()` keeps the same shape |

Models, controllers and services keep the `Model.find(...).sort().session()`, `doc.save()` style, so the business logic diff is small. `db/orm.js` is a deliberately small layer (about 700 lines), not full Mongoose: it supports the operators the code uses (`$in`, `$or`, `$ne`, `$gt…`, `$exists`, `$set`, `$inc`, `$unset`, upsert) and throws on anything else rather than guessing. Embedded-array searches use an explicit `$where` SQL fragment with bound parameters.

## Cutover steps

1. **Create a Supabase project** and copy its connection string (Project Settings, Database). Use the *Transaction pooler* string (port 6543) on Vercel; use the session pooler/direct string (port 5432) on Railway and for the scripts below.
2. **Put it in `.env`** as `DATABASE_URL=...` (see `.env.example`). Keep `MONGO_URI` there too, only for the import.
3. **Create the schema:** `npm run db:migrate` (or `supabase db push`). It is safe to re-run.
4. **Rehearse the import** (writes nothing):
   ```powershell
   npm run db:import-mongo
   ```
   It reads every collection, converts ids, validates each row through the same models the API uses, and reports rows that fail validation and rows whose references point at records that no longer exist. Fix or accept those before continuing (`--skip-orphans` drops orphaned rows; nothing is dropped otherwise).
5. **Maintenance window.** Stop API writes, take a final Mongo backup, then:
   ```powershell
   npm run db:import-mongo -- --apply
   ```
   Everything is written in **one transaction** into empty tables; any failure rolls back and leaves Supabase untouched. Row counts are verified before commit. Re-running against a non-empty database is refused.
6. **Deploy** this version with `DATABASE_URL` set (and remove `MONGO_URI` from the deployment). Check `/health` reports `"database": "connected"`, sign in, and compare a few customer balances and the trial balance against the old system.
7. Keep the MongoDB cluster read-only for a rollback period before decommissioning it.

## Things to know

- **Everyone must sign in again.** Existing tokens contain Mongo ObjectIds, which no longer match a user, so they get a 401 once.
- **Ids look different.** Imported records keep their old ObjectId bytes inside a UUID (`00000000-68a0-c0ee-800d-e347d93202ff`), so ordering and cross-references stay intact. Any frontend code that assumes 24-character ids needs relaxing. Malformed ids in URLs now return 404 instead of a 500.
- **Money is `double precision`**, the same numeric behaviour as the Mongo data and the JavaScript code. Converting to `numeric(14,2)` is a worthwhile follow-up, but it changes rounding behaviour, so it was kept out of this migration.
- **Row-level security is on with no policies.** The public Supabase Data API cannot read these tables; only the backend's database connection can. If you later want the frontend to query Supabase directly, add policies deliberately.
- **Two correctness improvements ride along.** Account balances are now updated atomically in the database (a sale and its payment posted at the same moment can no longer overwrite each other's balance), and a sale's customer-ledger "sale" and "payment" rows are written one after the other so their running balances are right.
- `/health` now returns `database` instead of `mongodb`.
- The importer needs dev dependencies (`mongodb`), so run it where `npm install` has been run without `--omit=dev`.
- `npm run db:backup` / `db:restore` now use `pg_dump` / `pg_restore`; see `SAAS_OPERATIONS.md`.

## Tests

`npm test` runs the suite against an in-process PostgreSQL (PGlite) built from the real migration, including an HTTP-level flow through register, products, sales, refunds, warranty claims, purchase orders, accounting reports, tenant isolation and password reset, plus the importer.
