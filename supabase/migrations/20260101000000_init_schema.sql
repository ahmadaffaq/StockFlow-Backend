-- StockFlow schema for Supabase (PostgreSQL).
--
-- Notes
--  * Every business-owned table carries tenant_id and is deleted with its business.
--  * Money/quantity columns are double precision to match the JavaScript number
--    semantics the application code (and the former MongoDB data) already used.
--  * Embedded Mongo arrays (sale items, refunds, warranty claims, PO line items,
--    journal lines) are JSONB columns on their parent row.
--  * The API server connects with the database owner role and enforces tenant
--    isolation itself. RLS is enabled with NO policies so the public Supabase
--    Data API (anon / authenticated keys) cannot read or write these tables.

-- ---------------------------------------------------------------- businesses
create table if not exists businesses (
  id              uuid primary key default gen_random_uuid(),
  name            text not null check (char_length(name) <= 120),
  normalized_name text,
  email           text,
  phone           text,
  address         text,
  website         text,
  currency        text not null default 'PKR',
  owner_id        uuid,
  status          text not null default 'active' check (status in ('active', 'suspended')),
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);
create unique index if not exists businesses_normalized_name_key
  on businesses (normalized_name) where normalized_name is not null;

-- -------------------------------------------------------------------- users
create table if not exists users (
  id                        uuid primary key default gen_random_uuid(),
  tenant_id                 uuid not null references businesses (id) on delete cascade,
  username                  text not null unique check (char_length(username) between 3 and 80),
  password                  text not null,
  role                      text not null default 'staff' check (role in ('admin', 'staff')),
  shop_name                 text,
  selling_point             text,
  address                   text,
  phone                     text,
  product_category          text,
  permissions               jsonb,
  password_version          integer not null default 0,
  email                     text,
  password_reset_token_hash text,
  password_reset_expires_at timestamptz
);
create unique index if not exists users_email_key on users (email) where email is not null;
create index if not exists users_tenant_idx on users (tenant_id);

-- ----------------------------------------------------------------- products
create table if not exists products (
  id                     uuid primary key default gen_random_uuid(),
  tenant_id              uuid not null references businesses (id) on delete cascade,
  name                   text not null,
  category               text not null,
  sub_category           text,
  brand                  text,
  vendor                 text,
  cost_per_piece         double precision not null default 0,
  selling_per_piece      double precision not null default 0,
  cost_per_carton        double precision not null default 0,
  selling_per_carton     double precision not null default 0,
  carton_quantity        double precision not null default 0,
  pieces_per_carton      double precision not null default 0,
  lose_pieces            double precision not null default 0,
  color                  text,
  stock_quantity         double precision not null default 0,
  total_pieces           double precision not null default 0,
  per_piece_profit       double precision not null default 0,
  total_unit_profit      double precision not null default 0,
  total_unit_cost        double precision not null default 0,
  sku                    text not null,
  date_added             timestamptz not null default now(),
  image                  text,
  warranty_months        double precision not null default 12,
  warranty_claimed_pieces double precision not null default 0,
  warehouse_address      text,
  status                 text not null default 'active' check (status in ('active', 'draft', 'trashed')),
  trashed_at             timestamptz,
  unique (tenant_id, sku)
);
create index if not exists products_tenant_status_idx on products (tenant_id, status);

-- ---------------------------------------------------------------- customers
create table if not exists customers (
  id              uuid primary key default gen_random_uuid(),
  tenant_id       uuid not null references businesses (id) on delete cascade,
  name            text not null,
  contact         text not null,
  email           text,
  address         text,
  current_balance double precision not null default 0,
  total_purchases double precision not null default 0,
  total_paid      double precision not null default 0,
  previous_due    double precision not null default 0,
  status          text not null default 'Active' check (status in ('Active', 'Inactive')),
  created_at      timestamptz not null default now()
);
create index if not exists customers_tenant_idx on customers (tenant_id, name);

create table if not exists customer_payments (
  id             uuid primary key default gen_random_uuid(),
  tenant_id      uuid not null references businesses (id) on delete cascade,
  customer_id    uuid not null references customers (id) on delete cascade,
  amount         double precision not null,
  payment_date   timestamptz not null default now(),
  payment_method text not null check (payment_method in ('Cash', 'Bank Transfer', 'Jazzcash', 'Easypaisa', 'Cheque')),
  reference_id   text,
  note           text,
  received_by    uuid,
  created_at     timestamptz not null default now()
);
create index if not exists customer_payments_customer_idx on customer_payments (tenant_id, customer_id);

create table if not exists customer_ledger_entries (
  id               uuid primary key default gen_random_uuid(),
  tenant_id        uuid not null references businesses (id) on delete cascade,
  customer_id      uuid not null references customers (id) on delete cascade,
  transaction_date timestamptz not null default now(),
  transaction_type text not null check (transaction_type in ('Sale', 'Payment', 'Refund', 'Opening Balance', 'Adjustment', 'Bad Debt Write-Off')),
  reference_id     uuid not null,
  reference_model  text not null check (reference_model in ('Sale', 'CustomerPayment', 'Customer')),
  description      text,
  debit            double precision not null default 0,
  credit           double precision not null default 0,
  running_balance  double precision not null,
  created_by       uuid,
  created_at       timestamptz not null default now()
);
create index if not exists customer_ledger_customer_idx
  on customer_ledger_entries (tenant_id, customer_id, transaction_date, created_at);

-- --------------------------------------------------------------- accounting
create table if not exists accounts (
  id                uuid primary key default gen_random_uuid(),
  tenant_id         uuid not null references businesses (id) on delete cascade,
  name              text not null,
  code              text not null,
  category          text not null check (category in ('Assets', 'Liabilities', 'Income', 'Expenses', 'Equity')),
  type              text,
  balance           double precision not null default 0,
  is_system_account boolean not null default false,
  description       text,
  created_at        timestamptz not null default now(),
  unique (tenant_id, code)
);
create index if not exists accounts_type_idx on accounts (tenant_id, type);

create table if not exists journal_entries (
  id              uuid primary key default gen_random_uuid(),
  tenant_id       uuid not null references businesses (id) on delete cascade,
  date            timestamptz not null default now(),
  description     text not null,
  reference_type  text,
  reference_id    uuid,
  idempotency_key text,
  reversal_of     uuid,
  entries         jsonb not null default '[]'::jsonb,
  created_by      uuid,
  created_at      timestamptz not null default now()
);
create unique index if not exists journal_entries_idempotency_key
  on journal_entries (tenant_id, idempotency_key) where idempotency_key is not null;
create index if not exists journal_entries_reference_idx on journal_entries (tenant_id, reference_id);

create table if not exists general_ledger_entries (
  id               uuid primary key default gen_random_uuid(),
  tenant_id        uuid not null references businesses (id) on delete cascade,
  account_id       uuid not null references accounts (id) on delete cascade,
  journal_entry_id uuid not null references journal_entries (id) on delete cascade,
  transaction_date timestamptz not null default now(),
  description      text,
  debit            double precision not null default 0,
  credit           double precision not null default 0,
  running_balance  double precision not null,
  created_at       timestamptz not null default now()
);
create index if not exists general_ledger_account_idx
  on general_ledger_entries (tenant_id, account_id, transaction_date);
create index if not exists general_ledger_date_idx
  on general_ledger_entries (tenant_id, transaction_date desc, created_at desc);

-- -------------------------------------------------------------------- sales
create table if not exists sales (
  id                      uuid primary key default gen_random_uuid(),
  tenant_id               uuid not null references businesses (id) on delete cascade,
  seller_id               uuid not null,
  seller_name             text,
  seller_address          text,
  seller_phone            text,
  business_name           text,
  cashier_name            text,
  items                   jsonb not null default '[]'::jsonb,
  total_quantity          double precision not null,
  total_amount            double precision not null,
  discount_total          double precision not null default 0,
  discount_amount         double precision not null default 0,
  net_amount              double precision not null,
  accounting_base_amount  double precision check (accounting_base_amount >= 0),
  accounting_revision     integer not null default 0,
  payment_status          text not null default 'Unpaid',
  payment_method          text not null default 'Cash',
  payment_proof_url       text,
  cash_amount             double precision not null default 0,
  change_amount           double precision not null default 0,
  paid_amount             double precision not null default 0,
  invoice_number          text,
  customer_name           text,
  customer_contact        text,
  customer_email          text,
  customer_id             uuid,
  due_amount              double precision not null default 0,
  due_date                timestamptz,
  created_at              timestamptz not null default now(),
  email_status            text not null default 'pending',
  email_error             text not null default '',
  email_message_id        text not null default '',
  edited                  boolean not null default false,
  edited_at               timestamptz,
  payment_parts           jsonb not null default '[]'::jsonb,
  refunds                 jsonb not null default '[]'::jsonb,
  warranty_claims         jsonb not null default '[]'::jsonb
);
create index if not exists sales_tenant_created_idx on sales (tenant_id, created_at desc);
create index if not exists sales_seller_idx on sales (tenant_id, seller_id, created_at desc);
create index if not exists sales_customer_idx on sales (tenant_id, customer_id);

-- ---------------------------------------------------------- purchase orders
create table if not exists purchase_orders (
  id                        uuid primary key default gen_random_uuid(),
  tenant_id                 uuid not null references businesses (id) on delete cascade,
  po_number                 text not null,
  po_date                   timestamptz not null default now(),
  expected_delivery_date    timestamptz,
  order_status              text not null default 'Pending',
  inventory_received        boolean not null default false,
  payment_status            text not null default 'Unpaid',
  reference                 text,
  vendor_name               text not null,
  vendor_id                 text not null,
  contact_person            text,
  vendor_address            text,
  vendor_phone              text,
  vendor_email              text,
  ship_to_name              text not null,
  ship_to_phone             text not null,
  ship_to_email             text not null,
  ship_to_address           text not null,
  items                     jsonb not null default '[]'::jsonb,
  subtotal                  double precision not null default 0,
  tax_total                 double precision not null default 0,
  discount_total            double precision not null default 0,
  shipping_charges          double precision not null default 0,
  grand_total               double precision not null default 0,
  payment_terms             text,
  payment_method            text not null,
  delivery_method           text,
  delivery_location         text,
  bank_receipt              text,
  cheque_receipt            text,
  created_by                text,
  approved_by               text,
  attachments               jsonb not null default '[]'::jsonb,
  purchase_type             text not null default 'Local',
  currency                  text not null default 'PKR',
  advance_amount            double precision not null default 0,
  credit_amount             double precision not null default 0,
  initial_payment           double precision not null default 0,
  initial_payment_date_time timestamptz,
  final_payment             double precision not null default 0,
  final_payment_date_time   timestamptz,
  advance_payment_date_time timestamptz,
  advance_approved_by       text,
  cash_paid                 double precision not null default 0,
  cash_payment_date_time    timestamptz,
  unique (tenant_id, po_number)
);
create index if not exists purchase_orders_date_idx on purchase_orders (tenant_id, po_date desc);

-- ------------------------------------------------------------------ vendors
create table if not exists vendors (
  id                 uuid primary key default gen_random_uuid(),
  tenant_id          uuid not null references businesses (id) on delete cascade,
  vendor_name        text not null,
  email              text,
  phone              text,
  company_name       text,
  address            jsonb,
  website            text,
  tax_number         text,
  payment_terms      text,
  preferred_currency text,
  notes              text,
  status             text not null default 'Active',
  created_at         timestamptz not null default now()
);
create index if not exists vendors_tenant_idx on vendors (tenant_id);

-- --------------------------------------------------------------- audit logs
create table if not exists audit_logs (
  id          uuid primary key default gen_random_uuid(),
  tenant_id   uuid not null references businesses (id) on delete cascade,
  actor_id    uuid not null,
  action      text not null,
  resource    text not null,
  resource_id text,
  status_code integer not null,
  request_id  text,
  created_at  timestamptz not null default now()
);
create index if not exists audit_logs_tenant_created_idx on audit_logs (tenant_id, created_at desc);

-- ------------------------------------------------------ lock down Data API
alter table businesses              enable row level security;
alter table users                   enable row level security;
alter table products                enable row level security;
alter table customers               enable row level security;
alter table customer_payments       enable row level security;
alter table customer_ledger_entries enable row level security;
alter table accounts                enable row level security;
alter table journal_entries         enable row level security;
alter table general_ledger_entries  enable row level security;
alter table sales                   enable row level security;
alter table purchase_orders         enable row level security;
alter table vendors                 enable row level security;
alter table audit_logs              enable row level security;
