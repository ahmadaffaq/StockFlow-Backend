# SaaS launch and data operations

## Tenant migration

New signups create a Business tenant and an admin owner. Registration now requires `email` alongside the existing username/password fields so password recovery can work; the frontend must send it. Login response shape and existing inventory/sales route paths remain in place. Refund, warranty, purchase-order, accounting, and catalog-management writes are admin-only. Staff accounts are created by a business admin at `POST /api/users/staff`.

Every tenant-owned Mongoose model adds `tenantId`; queries and aggregations are automatically constrained by the authenticated tenant context. Writes reject a conflicting tenant ID. Uploads are placed in tenant-specific Cloudinary folders.

Business admins can maintain invoice identity at `GET/PUT /api/business/profile`; audit events are readable at `GET /api/business/audit-logs` (maximum 100 per request). Existing `/api/auth/login` response shape and primary products, sales, customers, vendors, purchase-order, and accounting paths remain available. The frontend is not present in this workspace, so client behavior, field names, and rendered screens could not be exercised.

Request bodies for registration must now include an email address; the frontend should also add forgot/reset-password screens and the business profile/staff onboarding screens. Staff can create sales and see their own sale history; refund, warranty, sale editing, and resend-email operations now require an admin.

Login now issues an HttpOnly `stockflow_token` cookie and no longer returns the JWT in the JSON body. The frontend must send credentialed requests (`withCredentials: true` in Axios) and stop storing bearer tokens in localStorage. Logout is `POST /api/auth/logout`; cookie-authenticated state-changing requests require an allowed Origin. Production cookies use `Secure` and `SameSite=None` for cross-origin frontend/API deployments.

The existing production database has no tenant IDs. Do not deploy the new code against it until a migration plan is approved and rehearsed against a backup. The supplied migration command is intentionally not automatic because assigning all historical records to one tenant is correct only if the database contains one business. Existing IDs and globally unique SKU/account indexes also need migration review. After migration (or provisioning an empty database), run `npm run db:indexes`; production automatic index builds are disabled to avoid unsafe startup changes.

## Secrets

Set `MONGO_URI` or `MONGODB_URI`, `JWT_SECRET` (at least 32 random characters), `CLIENT_URL`, `SMTP_USER`, `SMTP_PASS`, and `EMAIL_FROM` in the deployment secret manager. The Atlas Vercel integration provides `MONGODB_URI`; the backend accepts either MongoDB variable name, with `MONGO_URI` taking precedence. For a specific database, include its name in the URI path or set optional `MONGO_DB_NAME`. Mongo diagnostics log only the selected variable name, host, and database, never credentials. A failed initial Mongoose connection is retried on a later API request. Never commit `.env`. Rotate database, JWT, SMTP, and Cloudinary credentials if any were ever committed or exposed. Configure only production frontend origins in `CLIENT_URL`/the CORS allowlist. `TRUST_PROXY_HOPS` must match the real proxy chain.

## Rate limiting and audit

The built-in limiter covers all API requests and limits login/signup/reset separately. It stores counters in process memory. It is a single-instance safety net only; configure a shared Redis-backed limiter before multi-instance/serverless production. Mutating authenticated API requests create append-only audit records containing actor, tenant, route, resource ID, response status, and timestamp; request bodies and secrets are deliberately excluded. Alert on audit write failures and set a retention policy.

## Backup

Install MongoDB Database Tools and schedule `npm run db:backup` from a trusted worker with read credentials. Set `BACKUP_DIR` to an encrypted volume or stream archives to encrypted object storage with restricted access and retention. The included script produces gzip archives but does not encrypt or upload them. Do not treat local archives as a production backup strategy.

## Restore drill

1. Restore an archive into an isolated staging database such as `Inventory_test`. Set `MONGO_URI` to that destination, `RESTORE_SOURCE_DATABASE=Inventory`, and `RESTORE_CONFIRM_DATABASE=Inventory_test`.
2. Run `npm run db:restore -- <archive-path>`. Restore explicitly remaps `Inventory.*` to `Inventory_test.*`; it refuses source/target matches unless `RESTORE_ALLOW_SOURCE_OVERWRITE=true` is deliberately set.
3. Verify tenant counts, sign-in, inventory, sales, customer balances, and financial reports; record recovery time and data-loss window.
4. Only run a production restore under the incident runbook and after taking a fresh backup. Restore uses `--drop` and replaces collections in the target database.

Production still needs scheduled off-site encrypted backups, monitoring/alerts, and a tested recovery objective (RPO/RTO).

## Sale accounting and P&L backfill

Sales now snapshot each product's unit cost at sale time and post COGS (debit Cost of Goods Sold, credit Inventory). Refunds post a debit to Sales Revenue and a credit to the chosen settlement account. Send `refundMethod` as `Cash`, `Bank`, or `Customer Credit`; omitted/unknown values default to `Customer Credit`. Returned units reverse the matching COGS and Inventory amounts. Sale edits and deletes append reversing journal entries instead of deleting accounting history. Journal postings use a unique tenant-scoped idempotency key.

Before deploying, take and verify a MongoDB backup, and ensure historical records have valid `tenantId` values. The backfill is dry-run by default:

```powershell
npm run db:backfill-sales
```

Review the counts, especially `salesMissingCost` and `refundsMissingCost`. Historical sales without saved cost snapshots use the product's **current** `costPerPiece` as an estimate and are tagged `backfill-current-cost`; this cannot reconstruct a historical cost that was never recorded. Refunds without a saved settlement method default to Customer Credit because the old records do not identify whether cash/bank was paid. Resolve uncertain estimates and settlement methods against source records before applying.

During a maintenance window with API writes stopped, after reviewing the dry run and confirming the backup, deploy the backend code and apply the unique indexes before the postings:

```powershell
npm run db:indexes
npm run db:backfill-sales -- --apply
```

The posting keys make reruns safe from duplicate entries. Recheck the P&L against Sales Revenue, COGS, Inventory, Cash/Bank, and Accounts Receivable ledger activity. Restart the backend after the migration; no frontend rebuild is needed for the added optional `refundMethod` field.
