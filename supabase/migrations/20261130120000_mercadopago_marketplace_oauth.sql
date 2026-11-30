-- Mercado Pago Marketplace OAuth foundation (sandbox-first).
-- Keeps existing Asaas records and functions intact.
alter table private.payment_gateway_accounts
  drop constraint if exists payment_gateway_accounts_provider_check;
alter table private.payment_gateway_accounts
  add constraint payment_gateway_accounts_provider_check
  check (provider = any (array['asaas'::text, 'pagarme'::text, 'mercadopago'::text]));

alter table private.payments
  drop constraint if exists payments_provider_check;
alter table private.payments
  add constraint payments_provider_check
  check (provider is null or provider = any (array['asaas'::text, 'pagarme'::text, 'mercadopago'::text]));

alter table private.payment_splits
  drop constraint if exists payment_splits_provider_check;
alter table private.payment_splits
  add constraint payment_splits_provider_check
  check (provider = any (array['asaas'::text, 'pagarme'::text, 'mercadopago'::text]));

alter table private.webhook_events
  drop constraint if exists webhook_events_provider_check;
alter table private.webhook_events
  add constraint webhook_events_provider_check
  check (provider = any (array['asaas'::text, 'pagarme'::text, 'mercadopago'::text]));

create table if not exists private.mercadopago_oauth_states (
  id uuid primary key default gen_random_uuid(),
  state_hash text not null unique,
  restaurant_id uuid not null references public.restaurantes(id) on delete cascade,
  user_id uuid not null,
  environment text not null check (environment in ('sandbox','production')),
  code_verifier text not null,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);
create index if not exists mercadopago_oauth_states_expires_idx
  on private.mercadopago_oauth_states(expires_at);
alter table private.mercadopago_oauth_states enable row level security;

create or replace function public.edge_create_mercadopago_oauth_state(
  p_state_hash text, p_restaurant_id uuid, p_user_id uuid,
  p_environment text, p_code_verifier text
) returns boolean
language plpgsql security definer set search_path = ''
as $$
begin
  if coalesce(auth.jwt()->>'role','') <> 'service_role' then
    raise exception 'Acesso restrito ao backend financeiro.' using errcode='42501';
  end if;
  if p_environment not in ('sandbox','production')
     or length(coalesce(p_state_hash,'')) < 40
     or length(coalesce(p_code_verifier,'')) not between 43 and 128 then
    raise exception 'Estado OAuth inválido.';
  end if;
  delete from private.mercadopago_oauth_states where expires_at < now();
  insert into private.mercadopago_oauth_states(state_hash,restaurant_id,user_id,environment,code_verifier,expires_at)
  values(p_state_hash,p_restaurant_id,p_user_id,p_environment,p_code_verifier,now()+interval '10 minutes');
  return true;
end;
$$;

create or replace function public.edge_consume_mercadopago_oauth_state(p_state_hash text)
returns table(restaurant_id uuid,user_id uuid,environment text,code_verifier text)
language plpgsql security definer set search_path = ''
as $$
begin
  if coalesce(auth.jwt()->>'role','') <> 'service_role' then
    raise exception 'Acesso restrito ao backend financeiro.' using errcode='42501';
  end if;
  return query
    delete from private.mercadopago_oauth_states s
    where s.state_hash=p_state_hash and s.expires_at>now()
    returning s.restaurant_id,s.user_id,s.environment,s.code_verifier;
end;
$$;

create or replace function public.edge_store_gateway_secret(
  p_restaurant_id uuid, p_provider text, p_environment text,
  p_provider_account_id text, p_wallet_id text, p_api_key text,
  p_onboarding_status text default 'active', p_metadata jsonb default '{}'::jsonb
) returns uuid
language plpgsql security definer set search_path = ''
as $$
declare v_account_id uuid; v_secret_id uuid; v_secret_name text;
begin
  if coalesce(auth.jwt()->>'role','') <> 'service_role' then
    raise exception 'Acesso restrito ao backend financeiro.' using errcode='42501';
  end if;
  if p_provider not in ('asaas','pagarme','mercadopago')
     or p_environment not in ('sandbox','production')
     or p_onboarding_status not in ('pending','under_review','active','rejected','suspended','disabled') then
    raise exception 'Configuração do recebedor inválida.';
  end if;
  if not exists (select 1 from public.restaurantes r where r.id=p_restaurant_id) then
    raise exception 'Restaurante não encontrado.';
  end if;
  if p_provider='asaas' and coalesce(length(trim(p_api_key)),0)<20 then
    raise exception 'A chave da subconta Asaas é obrigatória.';
  end if;
  if p_provider='mercadopago' and (
    coalesce(length(trim(p_api_key)),0)<40
    or coalesce(p_provider_account_id,'')=''
    or coalesce(p_metadata->>'tokenType','') not in ('Bearer','bearer')
  ) then
    raise exception 'Credenciais OAuth Mercado Pago inválidas.';
  end if;
  v_secret_name := 'pratopronto:'||p_provider||':'||p_environment||':'||p_restaurant_id::text;
  select a.id,a.vault_secret_id into v_account_id,v_secret_id
  from private.payment_gateway_accounts a
  where a.restaurant_id=p_restaurant_id and a.provider=p_provider and a.environment=p_environment
  for update;
  if p_api_key is not null and length(trim(p_api_key))>0 then
    if v_secret_id is null then
      v_secret_id := vault.create_secret(p_api_key,v_secret_name,'Credencial de gateway do restaurante '||p_restaurant_id::text);
    else
      perform vault.update_secret(v_secret_id,p_api_key,v_secret_name,'Credencial de gateway do restaurante '||p_restaurant_id::text);
    end if;
  end if;
  insert into private.payment_gateway_accounts(restaurant_id,provider,environment,provider_account_id,wallet_id,vault_secret_id,onboarding_status,metadata)
  values(p_restaurant_id,p_provider,p_environment,p_provider_account_id,p_wallet_id,v_secret_id,p_onboarding_status,coalesce(p_metadata,'{}'::jsonb))
  on conflict(restaurant_id,provider,environment) do update set
    provider_account_id=excluded.provider_account_id,
    wallet_id=excluded.wallet_id,
    vault_secret_id=coalesce(excluded.vault_secret_id,private.payment_gateway_accounts.vault_secret_id),
    onboarding_status=excluded.onboarding_status,
    metadata=excluded.metadata,updated_at=now()
  returning id into v_account_id;
  return v_account_id;
end;
$$;

revoke all on function public.edge_create_mercadopago_oauth_state(text,uuid,uuid,text,text) from public,anon,authenticated;
revoke all on function public.edge_consume_mercadopago_oauth_state(text) from public,anon,authenticated;
grant execute on function public.edge_create_mercadopago_oauth_state(text,uuid,uuid,text,text) to service_role;
grant execute on function public.edge_consume_mercadopago_oauth_state(text) to service_role;
revoke all on function public.edge_store_gateway_secret(uuid,text,text,text,text,text,text,jsonb) from public,anon,authenticated;
grant execute on function public.edge_store_gateway_secret(uuid,text,text,text,text,text,text,jsonb) to service_role;
