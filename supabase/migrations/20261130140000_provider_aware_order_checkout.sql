-- Route order checkout and storefront availability through the selected provider.
-- Backward-compatible defaults preserve existing Asaas clients and production behavior.
begin;

drop function if exists public.checkout_order(uuid,uuid);
create function public.checkout_order(
  p_quote_id uuid,
  p_request_id uuid,
  p_provider text default 'asaas',
  p_payment_environment text default 'production'
) returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare
  uid uuid := auth.uid();
  q public.quotes;
  existing public.orders;
  oid uuid := gen_random_uuid();
  order_data jsonb;
  payment_method text;
  next_status text;
  next_payment_status text;
begin
  perform private.enforce_rate_limit('orders.checkout',10,60);
  if not private.verified(uid) then
    raise exception 'Entre novamente e confirme seu e-mail.';
  end if;
  if p_provider not in ('asaas','mercadopago') or p_payment_environment not in ('production','sandbox') then
    raise exception 'Provedor ou ambiente de pagamento inválido.';
  end if;

  select * into existing from public.orders o where o.request_id=p_request_id limit 1;
  if existing.id is not null then
    if existing.user_id<>uid or existing.quote_id<>p_quote_id then
      raise exception 'Esta tentativa já pertence a outro pedido.';
    end if;
    if existing.payment_method in ('pix','credit_card') and existing.payment_status<>'paid'
       and (coalesce(existing.data#>>'{pagamento,provedor}','asaas')<>p_provider
         or coalesce(existing.data#>>'{pagamento,ambiente}','production')<>p_payment_environment) then
      raise exception 'Este pedido já foi iniciado com outro provedor ou ambiente. Não gere uma segunda cobrança; retome pelo provedor original.';
    end if;
    return jsonb_build_object('orderId',existing.id,'checkoutUrl',null,'status',existing.status,
      'paymentMethod',existing.payment_method,
      'checkoutState',case when existing.payment_method in ('pix','credit_card') and existing.payment_status<>'paid'
        then 'awaiting_payment' else 'none' end);
  end if;

  select * into q from public.quotes where id=p_quote_id for update;
  if q.id is null or q.user_id<>uid then raise exception 'Resumo de compra inválido.'; end if;
  if not exists(select 1 from public.restaurantes r
    where r.id=q.restaurant_id and r.ativo is true and r.account_status='active') then
    raise exception 'Empresa não está disponível para pedidos.';
  end if;
  if q.expires_at<=now() then raise exception 'O resumo expirou. Confira os valores novamente.'; end if;

  payment_method:=q.data->>'method';
  if payment_method not in ('maquina_entrega','pix','credit_card') then
    raise exception 'Forma de pagamento indisponível.';
  end if;

  if payment_method in ('pix','credit_card') and not exists(
    select 1 from private.payment_gateway_accounts a
    where a.restaurant_id=q.restaurant_id and a.provider=p_provider
      and a.environment=p_payment_environment and a.onboarding_status='active'
      and a.vault_secret_id is not null
  ) then
    raise exception 'O restaurante ainda não conectou uma conta ativa do provedor de pagamento selecionado.';
  end if;

  next_status:=case when payment_method in ('pix','credit_card') then 'aguardando_pagamento' else 'confirmado' end;
  next_payment_status:=case when payment_method in ('pix','credit_card') then 'pending' else 'pendente_entrega' end;
  order_data:=jsonb_build_object(
    'companyId',q.data->>'companyId','userId',uid,'cliente',q.data->'cliente','entrega',q.data->'entrega',
    'itens',q.data->'itens','subtotal',(q.data->>'subtotal')::numeric,'taxaEntrega',(q.data->>'taxaEntrega')::numeric,
    'total',(q.data->>'total')::numeric,'estimateMinutes',(q.data->>'estimateMinutes')::int,'observacao',q.data->>'note',
    'pagamento',jsonb_build_object('metodo',payment_method,
      'modalidade',case when payment_method='pix' then 'pix' when payment_method='credit_card' then 'cartao_credito' else 'debito_credito' end,
      'provedor',case when payment_method in ('pix','credit_card') then p_provider else 'entrega' end,
      'ambiente',p_payment_environment,'status',next_payment_status,'referencia',''),
    'status',next_status,'deliveryVerificationRequired',false,'assignedCourier',''
  );

  insert into public.orders(id,user_id,restaurant_id,items,delivery_address,total_cents,payment_method,
    payment_status,status,data,quote_id,request_id,delivery_status,delivery_verification_required)
  values(oid,uid,q.restaurant_id,q.data->'itens',q.data->'entrega',
    round(((q.data->>'total')::numeric)*100)::int,payment_method,next_payment_status,next_status,
    order_data,p_quote_id,p_request_id,'unassigned',false);

  insert into public.order_events(order_id,data)
  values(oid,jsonb_build_object('status',next_status,'kind','created','by',uid,'at',now()));

  return jsonb_build_object('orderId',oid,'checkoutUrl',null,'status',next_status,
    'paymentMethod',payment_method,
    'checkoutState',case when payment_method in ('pix','credit_card') then 'awaiting_payment' else 'none' end);
end;
$$;

revoke all on function public.checkout_order(uuid,uuid,text,text) from public,anon;
grant execute on function public.checkout_order(uuid,uuid,text,text) to authenticated,service_role;

-- Replace the previous Asaas-only storefront function with a provider-aware version.
drop function if exists public.get_storefront(text,text);
create function public.get_storefront(
  p_slug text,
  p_payment_environment text default 'production',
  p_provider text default 'asaas'
) returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
declare
  rid uuid;
  r public.restaurantes;
  s jsonb;
begin
  if p_payment_environment not in ('production','sandbox') or p_provider not in ('asaas','mercadopago') then
    raise exception 'Ambiente ou provedor de pagamento inválido.' using errcode='22023';
  end if;
  rid:=private.restaurant_id_from_slug(p_slug);
  if rid is null then raise exception 'Empresa não encontrada.'; end if;
  select * into r from public.restaurantes where id=rid;
  if r.ativo is distinct from true or r.account_status is distinct from 'active' then
    raise exception 'Empresa não está disponível.';
  end if;
  select data into s from public.restaurant_settings where restaurante_id=rid;
  s:=coalesce(s,'{}'::jsonb);
  return jsonb_build_object(
    'companyId',r.slug,'restaurantId',r.id,'name',coalesce(s->>'name',r.nome),
    'phone',coalesce(s->>'phone',r.telefone,''),'address',coalesce(s->'address','{}'::jsonb),
    'hours',coalesce(s->'hours','[]'::jsonb),'zones',coalesce(s->'zones','[]'::jsonb),
    'timezone',coalesce(s->>'timezone','America/Sao_Paulo'),
    'estimateMinutes',coalesce((s->>'estimateMinutes')::int,45),
    'methods',(select coalesce(jsonb_agg(method),'[]'::jsonb) from (
      select 'maquina_entrega'::text as method where coalesce(s->'methods','[]'::jsonb) ? 'maquina_entrega'
      union all
      select 'pix'::text where exists(
        select 1 from private.payment_gateway_accounts a
        where a.restaurant_id=rid and a.provider=p_provider and a.environment=p_payment_environment
          and a.onboarding_status='active' and a.vault_secret_id is not null
      )
      union all
      select 'credit_card'::text where exists(
        select 1 from private.payment_gateway_accounts a
        where a.restaurant_id=rid and a.provider=p_provider and a.environment=p_payment_environment
          and a.onboarding_status='active' and a.vault_secret_id is not null
      )
    ) enabled_methods),
    'open',r.ativo and coalesce((s->>'acceptingOrders')::boolean,false),
    'configured',s<>'{}'::jsonb,'environment',p_payment_environment,'provider',p_provider
  );
end;
$$;
revoke all on function public.get_storefront(text,text,text) from public;
grant execute on function public.get_storefront(text,text,text) to anon,authenticated,service_role;
comment on function public.get_storefront(text,text,text) is
  'Public read-only storefront with provider-specific payment method availability; defaults to Asaas production for legacy callers.';

commit;
