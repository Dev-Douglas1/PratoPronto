import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { PGlite } from '@electric-sql/pglite'

const migrationFiles = [
  'supabase/migrations/20261130120000_mercadopago_marketplace_oauth.sql',
  'supabase/migrations/20261130130000_mercadopago_checkout_webhooks.sql',
  'supabase/migrations/20261130140000_provider_aware_order_checkout.sql',
  'supabase/migrations/20261130150000_provider_aware_order_quote.sql',
  'supabase/migrations/20261130160000_mercadopago_refunds_chargebacks.sql',
  'supabase/migrations/20261130170000_mercadopago_chargeback_lifecycle.sql',
]

const schemaFixture = `
create role anon; create role authenticated; create role service_role;
create schema auth; create schema private; create schema vault;
create function auth.uid() returns uuid language sql stable as $$ select null::uuid $$;
create function auth.jwt() returns jsonb language sql stable as $$ select '{}'::jsonb $$;
create table vault.secrets(id uuid primary key default gen_random_uuid(),name text,secret text,description text);
create function vault.create_secret(text,text,text) returns uuid language plpgsql as $$
declare x uuid; begin insert into vault.secrets(secret,name,description) values($1,$2,$3) returning id into x; return x; end $$;
create function vault.update_secret(uuid,text,text,text) returns uuid language plpgsql as $$
begin update vault.secrets set secret=$2,name=$3,description=$4 where id=$1; return $1; end $$;
create table public.profiles(id uuid primary key,nome text default '',email text default '',telefone text default '',endereco text default '',numero text default '',bairro text default '',complemento text default '',cep text default '',cidade text default '',uf text default '');
create table public.restaurantes(id uuid primary key default gen_random_uuid(),slug text,nome text,telefone text,ativo boolean default true,account_status text default 'active');
create table public.restaurant_settings(restaurante_id uuid primary key,data jsonb,updated_by uuid);
create table public.restaurant_members(restaurante_id uuid,profile_id uuid,role text,active boolean);
create table public.products(id uuid primary key default gen_random_uuid(),restaurant_id uuid,slug text,name text,price_cents int,config jsonb default '{}',promotion jsonb,active boolean default true);
create table public.quotes(id uuid primary key,user_id uuid,restaurant_id uuid,data jsonb,revision uuid,expires_at timestamptz);
create table public.orders(id uuid primary key default gen_random_uuid(),user_id uuid,restaurant_id uuid,items jsonb,delivery_address jsonb,total_cents int,payment_method text,payment_status text default 'pending',status text default 'received',data jsonb default '{}',quote_id uuid,request_id uuid,delivery_status text default 'unassigned',delivery_verification_required boolean default true,assigned_pilot_id uuid,created_at timestamptz default now(),updated_at timestamptz default now());
create unique index orders_user_request on public.orders(user_id,request_id);
create table public.order_events(id uuid primary key default gen_random_uuid(),order_id uuid,data jsonb,created_at timestamptz default now());
create table public.refund_requests(id uuid primary key,user_id uuid,status text default 'pendente',data jsonb,restaurant_id uuid,updated_at timestamptz default now());
create function private.enforce_rate_limit(text,int,int) returns void language sql as $$ select $$;
create function private.verified(uuid) returns boolean language sql as $$ select true $$;
create function private.restaurant_id_from_slug(text) returns uuid language sql as $$ select null::uuid $$;
create function private.normalize_search(text) returns text language sql as $$ select lower(coalesce($1,'')) $$;
create function private.restaurant_role(uuid,uuid) returns text language sql as $$ select 'owner'::text $$;
create table private.payment_gateway_accounts(id uuid primary key default gen_random_uuid(),restaurant_id uuid,provider text check(provider in ('asaas','pagarme')),environment text check(environment in ('sandbox','production')),provider_account_id text,wallet_id text,vault_secret_id uuid,onboarding_status text,metadata jsonb default '{}',created_at timestamptz default now(),updated_at timestamptz default now(),unique(restaurant_id,provider,environment));
create table private.payments(id uuid primary key default gen_random_uuid(),restaurant_id uuid,order_id uuid,purpose text,provider text check(provider is null or provider in ('asaas','pagarme')),environment text,idempotency_key text unique,provider_payment_id text,method text,status text,gross_amount_cents bigint,items_subtotal_cents bigint,delivery_fee_cents bigint,commission_rate_bps int,commission_base_cents bigint,platform_commission_cents bigint,gateway_fee_cents bigint,gateway_fee_payer text,restaurant_net_cents bigint,checkout_expires_at timestamptz,paid_at timestamptz,refunded_at timestamptz,metadata jsonb default '{}',created_at timestamptz default now(),updated_at timestamptz default now(),currency char(3) default 'BRL');
create table private.payment_splits(id uuid primary key default gen_random_uuid(),payment_id uuid,restaurant_id uuid,recipient_type text check(recipient_type in ('platform','restaurant')),provider text check(provider in ('asaas','pagarme')),provider_split_id text,provider_recipient_id text,amount_cents bigint,status text default 'pending',processing_fee_responsibility text default 'restaurant',chargeback_liable boolean default false,settled_at timestamptz,reversed_at timestamptz,metadata jsonb default '{}',created_at timestamptz default now(),updated_at timestamptz default now(),unique(payment_id,recipient_type));
create table private.webhook_events(id uuid primary key default gen_random_uuid(),provider text check(provider in ('asaas','pagarme')),environment text check(environment in ('sandbox','production')),external_event_id text,event_type text,payment_id uuid,signature_verified boolean default false,processing_status text default 'received',attempts int default 0,payload_redacted jsonb default '{}',received_at timestamptz default now(),processed_at timestamptz,last_error text,unique(provider,environment,external_event_id));
create table private.financial_journals(id uuid primary key default gen_random_uuid(),event_type text,source_type text,source_id text,idempotency_key text unique,metadata jsonb default '{}',created_at timestamptz default now(),currency char(3) default 'BRL');
create table private.financial_ledger(id uuid primary key default gen_random_uuid(),journal_id uuid,line_no smallint,account_code text,restaurant_id uuid,debit_cents bigint default 0,credit_cents bigint default 0,description text default '',created_at timestamptz default now());
`

test('migrations Mercado Pago aplicam em PostgreSQL isolado sem alterar o banco conectado', async () => {
  const db = new PGlite()
  try {
    await db.exec(schemaFixture)
    for (const file of migrationFiles) {
      const sql = await readFile(file, 'utf8')
      await assert.doesNotReject(db.exec(sql), file)
    }
    const constraints = await db.query(`
      select conname from pg_constraint
      where conrelid in ('private.payment_gateway_accounts'::regclass,
        'private.payments'::regclass,'private.payment_splits'::regclass,
        'private.webhook_events'::regclass)
    `)
    assert.ok(constraints.rows.length >= 4)
    const functions = await db.query(`
      select count(*)::int as total from pg_proc p
      join pg_namespace n on n.oid=p.pronamespace
      where n.nspname='public' and p.proname like '%mercadopago%'
    `)
    assert.ok(functions.rows[0].total >= 10)
  } finally {
    await db.close()
  }
})
