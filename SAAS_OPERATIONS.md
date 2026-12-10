# SaaS launch and data operations

## Tenant migration

New signups create a Business tenant and an admin owner. Registration now requires `email` alongside the existing username/password fields so password recovery can work; the frontend must send it. Login response shape and existing inventory/sales route paths remain in place. Refund, warranty, purchase-order, accounting, and catalog-management writes are admin-only. Staff accounts are created by a business admin at `POST /api/users/staff`.

Every tenant-owned table has a `tenant_id` column (a foreign key to `businesses`, deleted with the business); the data layer in `db/orm.js` constrains every query, update and delete to the authenticated tenant context and fails closed when there is none. Writes reject a conflicting tenant ID. Row-level security is enabled on every table with no policies, so the public Supabase Data API (anon/authenticated keys) cannot reach them; only the API server's database connection can. Uploads are placed in tenant-specific Cloudinary folders.

Business admins can maintain invoice identity at `GET/PUT /api/business/profile`; audit events are readable at `GET /api/business/audit-logs` (maximum 100 per request). Existing `/api/auth/login` response shape and primary products, sales, customers, vendors, purchase-order, and accounting paths remain available. The frontend is not present in this workspace, so client behavior, field names, and rendered screens could not be exercised.

Request bodies for registration must now include an email address; the frontend should also add forgot/reset-password screens and the business profile/staff onboarding screens. Staff can create sales and see their own sale history; refund, warranty, sale editing, and resend-email operations now require an admin.

Login now issues an HttpOnly `stockflow_token` cookie and no longer returns the JWT in the JSON body. The frontend must send credentialed requests (`withCredentials: true` in Axios) and stop storing bearer tokens in localStorage. Logout is `POST /api/auth/logout`; cookie-authenticated state-changing requests require an allowed Origin. Production cookies use `Secure` and `SameSite=None` for cross-origin frontend/API deployments.

The database is Supabase Postgres. Create the schema with `npm run db:migrate` (or `supabase db push`), and copy legacy MongoDB data with `npm run db:import-mongo`; see [SUPABASE_MIGRATION.md](SUPABASE_MIGRATION.md). Every imported record must already have a `tenantId`; the importer reports any that do not and refuses to write them.

## Secrets

Set `DATABASE_URL` (the Supabase Postgres connection string), `JWT_SECRET` (at least 32 random characters), `CLIENT_URL`, `SMTP_USER`, `SMTP_PASS`, and `EMAIL_FROM` in the deployment secret manager. `SUPABASE_DB_URL` and `POSTGRES_URL` are accepted as aliases, with `DATABASE_URL` taking precedence. On Vercel or any other serverless host use the **transaction pooler** string (port 6543); on a long-running host such as Railway use the session pooler or direct string (port 5432). `DATABASE_POOL_MAX` (default 5) caps connections per instance. Connection diagnostics log only the selected variable name, host, port, and database, never credentials. A failed initial connection is retried on a later API request. Never commit `.env`. Rotate database, JWT, SMTP, and Cloudinary credentials if any were ever committed or exposed. Configure only production frontend origins in `CLIENT_URL`/the CORS allowlist. `TRUST_PROXY_HOPS` must match the real proxy chain.

## Rate limiting and audit

The built-in limiter covers all API requests and limits login/signup/reset separately. It stores counters in process memory. It is a single-instance safety net only; configure a shared Redis-backed limiter before multi-instance/serverless production. Mutating authenticated API requests create append-only audit records containing actor, tenant, route, resource ID, response status, and timestamp; request bodies and secrets are deliberately excluded. Alert on audit write failures and set a retention policy.

## Backup

Supabase takes daily backups on paid plans (and offers point-in-time recovery as an add-on); enable them in the project settings. For your own copies, install the PostgreSQL client tools (`pg_dump`, `pg_restore`) and schedule `npm run db:backup` from a trusted worker. `pg_dump` needs the direct or session-pooler connection string, not the transaction pooler. Set `BACKUP_DIR` to an encrypted volume or stream archives to encrypted object storage with restricted access and retention. The script writes a custom-format archive but does not encrypt or upload it. Do not treat local archives as a production backup strategy.

## Restore drill

1. Create an isolated staging Supabase project and set `DATABASE_URL` to its direct/session connection string.
2. Set `RESTORE_CONFIRM_HOST`, `RESTORE_CONFIRM_DATABASE` and `RESTORE_CONFIRM_USER` to that project's database host, database name and user (for Supabase poolers the user is `postgres.<project-ref>`; the host alone is shared by many projects), then run `npm run db:restore -- <archive-path>`. The restore refuses to run unless the confirmed host, database and user all match the target exactly.
3. Verify tenant counts, sign-in, inventory, sales, customer balances, and financial reports; record recovery time and data-loss window.
4. Only run a production restore under the incident runbook and after taking a fresh backup. Restore uses `--clean` and drops and recreates the tables in the target database.

Production still needs scheduled off-site encrypted backups, monitoring/alerts, and a tested recovery objective (RPO/RTO).

## Sale accounting and P&L backfill

Sales now snapshot each product's unit cost at sale time and post COGS (debit Cost of Goods Sold, credit Inventory). Refunds post a debit to Sales Revenue and a credit to the chosen settlement account. Send `refundMethod` as `Cash`, `Bank`, or `Customer Credit`; omitted/unknown values default to `Customer Credit`. Returned units reverse the matching COGS and Inventory amounts. Sale edits and deletes append reversing journal entries instead of deleting accounting history. Journal postings use a unique tenant-scoped idempotency key.

Before running it, take and verify a database backup, and ensure historical records have valid `tenantId` values. The backfill is dry-run by default:

```powershell
npm run db:backfill-sales
```

Review the counts, especially `salesMissingCost` and `refundsMissingCost`. Historical sales without saved cost snapshots use the product's **current** `costPerPiece` as an estimate and are tagged `backfill-current-cost`; this cannot reconstruct a historical cost that was never recorded. Refunds without a saved settlement method default to Customer Credit because the old records do not identify whether cash/bank was paid. Resolve uncertain estimates and settlement methods against source records before applying.

During a maintenance window with API writes stopped, after reviewing the dry run and confirming the backup, apply the postings (the unique idempotency index is part of the schema migration):

```powershell
npm run db:migrate
npm run db:backfill-sales -- --apply
```

The posting keys make reruns safe from duplicate entries. Recheck the P&L against Sales Revenue, COGS, Inventory, Cash/Bank, and Accounts Receivable ledger activity. Restart the backend after the migration; no frontend rebuild is needed for the added optional `refundMethod` field.

## Platform owner console (`/platform`)

The SaaS owner manages every business from `<frontend URL>/platform`: plans, trial/subscription end dates, usage limits, which modules each business's admin dashboard has, suspension, user password resets, private notes, the platform team, and an activity log. Business accounts can never sign in there, and platform accounts can never use business routes.

Setup, once per environment:

1. Apply the migration `supabase/migrations/20261210000000_platform_owner.sql` (`npm run db:migrate`). It is additive: existing businesses get the "standard" plan, every module on, no limits and no end date, so nothing changes for them.
2. Create the first owner (there is no web signup for this):
   `npm run platform:create-owner -- --username <name> --email <email>`
   It prints a generated password once, or uses `PLATFORM_OWNER_PASSWORD` if set. Add `--reset-password` to reset an existing owner.
3. Optional settings:
   - `PLATFORM_JWT_SECRET`: separate signing key for console sessions (otherwise derived from `JWT_SECRET`).
   - `TRIAL_DAYS`: when greater than 0, new signups start a time-limited trial that ends after that many days. Unset or 0 means new businesses start on the trial plan with no end date.

Rules live in `services/subscription.js` (plans, modules, limit presets) and are enforced by the API: suspended, closed or expired businesses are refused at login and on every request; a switched-off module returns `403 FEATURE_DISABLED`; limits return `403 PLAN_LIMIT_REACHED` when creating staff or products.
