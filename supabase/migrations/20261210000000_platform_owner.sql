-- Platform owner (SaaS operator) layer.
--
-- Adds per-business subscription fields (plan, status, trial/subscription end,
-- module access, usage limits) and platform-level accounts that manage every
-- business. Additive only: existing businesses keep working unchanged
-- ("standard" plan, every module enabled, no limits, no expiry).

-- Business subscription and access control --------------------------------
alter table businesses drop constraint if exists businesses_status_check;
alter table businesses
  add constraint businesses_status_check check (status in ('active', 'trial', 'suspended', 'cancelled'));

alter table businesses add column if not exists plan text;
update businesses set plan = 'standard' where plan is null;
alter table businesses alter column plan set default 'trial';
alter table businesses alter column plan set not null;

-- Module switches for the business's admin dashboard. Missing keys mean enabled.
alter table businesses add column if not exists features jsonb not null default '{}'::jsonb;
-- Usage limits, e.g. {"maxStaff": 3, "maxProducts": 500}. Missing/null means unlimited.
alter table businesses add column if not exists limits jsonb not null default '{}'::jsonb;
alter table businesses add column if not exists subscription_ends_at timestamptz;
alter table businesses add column if not exists suspended_reason text;
alter table businesses add column if not exists suspended_at timestamptz;
-- Private notes kept by the platform team (never shown to the business).
alter table businesses add column if not exists platform_notes text;

-- Platform team accounts (not tied to any business) ------------------------
create table if not exists platform_admins (
  id               uuid primary key default gen_random_uuid(),
  username         text not null unique check (char_length(username) between 3 and 80),
  email            text,
  password         text not null,
  role             text not null default 'support' check (role in ('owner', 'support')),
  status           text not null default 'active' check (status in ('active', 'disabled')),
  password_version integer not null default 0,
  last_login_at    timestamptz,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now()
);

-- What the platform team did, and to which business --------------------------
create table if not exists platform_audit_logs (
  id          uuid primary key default gen_random_uuid(),
  actor_id    uuid,
  actor_name  text,
  action      text not null,
  business_id uuid references businesses (id) on delete set null,
  details     jsonb,
  created_at  timestamptz not null default now()
);
create index if not exists platform_audit_logs_created_idx on platform_audit_logs (created_at desc);
create index if not exists platform_audit_logs_business_idx on platform_audit_logs (business_id, created_at desc);

-- The API connects as the table owner; RLS keeps the Supabase anon/auth roles out.
alter table platform_admins     enable row level security;
alter table platform_audit_logs enable row level security;
