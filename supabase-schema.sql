-- Run this in Supabase SQL Editor (https://supabase.com/dashboard/project/ynkqjexrgwzvpskifzje/sql)

create table if not exists bookings (
  id text primary key,
  booker_name text not null,
  booker_email text,
  booker_phone text not null,
  guest_names text,
  items_json text not null,
  total_guests integer not null default 1,
  subtotal_amount numeric not null default 0,
  discount_amount numeric not null default 0,
  coupon_code text,
  total_amount numeric not null default 0,
  status text not null,
  utr_number text,
  payment_mode text,
  amount_paid_reported numeric,
  merchant_order_id text,
  phonepe_transaction_id text,
  screenshot_base64 text,
  screenshot_mime text,
  screenshot_sha256 text,
  screenshot_locked boolean default false,
  payment_submitted_at timestamptz,
  verified_at timestamptz,
  verified_by text,
  rejection_reason text,
  ticket_signature text,
  tickets jsonb default '[]'::jsonb,
  whatsapp_status text default 'PENDING',
  whatsapp_sent_at timestamptz,
  checked_in integer default 0,
  checked_in_at timestamptz,
  expires_at timestamptz,
  created_at timestamptz default now()
);

create table if not exists used_approval_tokens (
  jti text primary key,
  booking_id text not null,
  action text not null,
  used_at timestamptz default now()
);

create table if not exists whatsapp_logs (
  id bigserial primary key,
  booking_id text,
  recipient_phone text not null,
  recipient_type text not null,
  message_type text not null,
  status text not null,
  provider_message_id text,
  error_message text,
  created_at timestamptz default now()
);

create table if not exists settings (
  key text primary key,
  value text not null
);

create table if not exists coupons (
  code text primary key,
  discount_percent integer not null,
  max_uses integer,
  used_count integer default 0,
  note text,
  active boolean default true,
  created_at timestamptz default now()
);

create table if not exists audit_logs (
  id bigserial primary key,
  booking_id text,
  action text not null,
  actor text,
  details text,
  ip_address text,
  created_at timestamptz default now()
);

-- Disable RLS if using publishable key from server (or use service_role key with RLS enabled)
alter table bookings disable row level security;
alter table settings disable row level security;
alter table coupons disable row level security;
alter table audit_logs disable row level security;
alter table used_approval_tokens disable row level security;
alter table whatsapp_logs disable row level security;

grant all on table bookings, settings, coupons, audit_logs, used_approval_tokens, whatsapp_logs to anon, authenticated, service_role;
grant usage, select on sequence audit_logs_id_seq to anon, authenticated, service_role;
grant usage, select on sequence whatsapp_logs_id_seq to anon, authenticated, service_role;
