-- Mercado Pago Checkout Pro + conciliação de pedidos (sandbox-first).
-- Esta migration é proposta em PR; NÃO aplicar em produção nesta etapa.

create or replace function public.edge_prepare_mercadopago_order_payment(
  p_order_id uuid, p_environment text
) returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare o public.orders; p private.payments; pid uuid; subtotal bigint; fee bigint; commission bigint;
begin
  if coalesce(auth.jwt()->>'role','')<>'service_role' then
    raise exception 'Acesso restrito ao backend financeiro.' using errcode='42501';
  end if;
  if p_environment not in ('sandbox','production') then raise exception 'Ambiente de pagamento inválido.'; end if;
  select * into o from public.orders where id=p_order_id for update;
  if o.id is null then raise exception 'Pedido não encontrado.'; end if;
  if o.payment_method not in ('pix','credit_card') or o.status<>'aguardando_pagamento' or o.payment_status<>'pending' then
    raise exception 'Pedido não está aguardando pagamento online.';
  end if;
  if not exists(select 1 from private.payment_gateway_accounts a where a.restaurant_id=o.restaurant_id
    and a.provider='mercadopago' and a.environment=p_environment and a.onboarding_status='active') then
    raise exception 'Restaurante não possui conta Mercado Pago conectada neste ambiente.';
  end if;
  subtotal:=round((o.data->>'subtotal')::numeric*100)::bigint;
  fee:=greatest(0,o.total_cents-subtotal);
  if subtotal<=0 or subtotal>o.total_cents then raise exception 'Base de cálculo do pedido inválida.'; end if;
  commission:=round(subtotal*500/10000.0)::bigint;
  insert into private.payments(restaurant_id,order_id,purpose,provider,environment,idempotency_key,method,status,
    gross_amount_cents,items_subtotal_cents,delivery_fee_cents,commission_rate_bps,commission_base_cents,
    platform_commission_cents,gateway_fee_payer)
  values(o.restaurant_id,o.id,'order','mercadopago',p_environment,'mercadopago-order:'||o.id::text,
    case when o.payment_method='credit_card' then 'credit_card' else 'pix' end,'pending',
    o.total_cents,subtotal,fee,500,subtotal,commission,'restaurant')
  on conflict(idempotency_key) do nothing returning id into pid;
  if pid is null then
    select * into p from private.payments where idempotency_key='mercadopago-order:'||o.id::text for update;
    if p.provider_payment_id is not null then
      return jsonb_build_object('paymentId',p.id,'created',false,'inProgress',false,'providerPaymentId',p.provider_payment_id,
        'preferenceId',p.metadata->>'preferenceId','status',p.status,'amountCents',p.gross_amount_cents);
    end if;
    if p.metadata ? 'preferenceId' and p.status='awaiting_payment' then
      return jsonb_build_object('paymentId',p.id,'created',false,'inProgress',false,
        'preferenceId',p.metadata->>'preferenceId','status',p.status,'amountCents',p.gross_amount_cents);
    end if;
    if p.status in ('pending','failed') then
      update private.payments set status='pending',metadata=metadata-'lastProviderError',updated_at=now() where id=p.id;
      return jsonb_build_object('paymentId',p.id,'created',true,'inProgress',false,'amountCents',p.gross_amount_cents,
        'commissionCents',p.platform_commission_cents,'restaurantId',p.restaurant_id,'status','pending');
    end if;
    return jsonb_build_object('paymentId',p.id,'created',false,'inProgress',true,'status',p.status);
  end if;
  return jsonb_build_object('paymentId',pid,'created',true,'inProgress',false,'amountCents',o.total_cents,
    'commissionCents',commission,'restaurantId',o.restaurant_id,'status','pending');
end;
$$;

create or replace function public.edge_set_mercadopago_preference(
  p_payment_id uuid,p_preference_id text,p_init_point text,p_sandbox_init_point text
) returns boolean
language plpgsql security definer set search_path = ''
as $$
begin
  if coalesce(auth.jwt()->>'role','')<>'service_role' then
    raise exception 'Acesso restrito ao backend financeiro.' using errcode='42501';
  end if;
  if coalesce(length(p_preference_id),0)<8 or p_init_point !~ '^https://(www\.)?mercadopago\.' then
    raise exception 'Preferência Mercado Pago inválida.';
  end if;
  update private.payments set status='awaiting_payment',
    metadata=coalesce(metadata,'{}'::jsonb)||jsonb_build_object('preferenceId',p_preference_id,
      'checkoutUrl',p_init_point,'sandboxCheckoutUrl',p_sandbox_init_point),
    updated_at=now()
  where id=p_payment_id and provider='mercadopago' and provider_payment_id is null
    and status in ('pending','awaiting_payment');
  return found;
end;
$$;

create or replace function public.edge_lookup_mercadopago_payment(p_provider_payment_id text)
returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
declare p private.payments;
begin
  if coalesce(auth.jwt()->>'role','')<>'service_role' then
    raise exception 'Acesso restrito ao backend financeiro.' using errcode='42501';
  end if;
  select * into p from private.payments where provider='mercadopago'
    and provider_payment_id=p_provider_payment_id limit 1;
  if p.id is null then return null; end if;
  return jsonb_build_object('paymentId',p.id,'orderId',p.order_id,'restaurantId',p.restaurant_id,
    'purpose',p.purpose,'method',p.method,'environment',p.environment,'grossAmountCents',p.gross_amount_cents,
    'commissionCents',p.platform_commission_cents,'status',p.status);
end;
$$;

create or replace function public.edge_record_mercadopago_webhook(
  p_event_id text,p_event_type text,p_environment text,p_payload jsonb
) returns boolean
language plpgsql security definer set search_path = ''
as $$
declare existing_status text;
begin
  if coalesce(auth.jwt()->>'role','')<>'service_role' then
    raise exception 'Acesso restrito ao backend financeiro.' using errcode='42501';
  end if;
  select processing_status into existing_status from private.webhook_events
  where provider='mercadopago' and environment=p_environment and external_event_id=p_event_id for update;
  if found and existing_status in ('processed','ignored') then return false; end if;
  if found then
    update private.webhook_events set processing_status='processing',attempts=attempts+1,
      signature_verified=true,last_error=null,payload_redacted=coalesce(p_payload,'{}'::jsonb)
    where provider='mercadopago' and environment=p_environment and external_event_id=p_event_id;
    return true;
  end if;
  insert into private.webhook_events(provider,environment,external_event_id,event_type,signature_verified,
    processing_status,attempts,payload_redacted)
  values('mercadopago',p_environment,p_event_id,p_event_type,true,'processing',1,coalesce(p_payload,'{}'::jsonb));
  return true;
end;
$$;

create or replace function public.edge_finish_mercadopago_webhook(
  p_event_id text,p_environment text,p_status text,p_error text default null
) returns boolean
language plpgsql security definer set search_path = ''
as $$
begin
  if coalesce(auth.jwt()->>'role','')<>'service_role' then
    raise exception 'Acesso restrito ao backend financeiro.' using errcode='42501';
  end if;
  if p_status not in ('processed','ignored','failed') then raise exception 'Status de webhook inválido.'; end if;
  update private.webhook_events set processing_status=p_status,
    processed_at=case when p_status='processed' then now() else processed_at end,
    last_error=left(coalesce(p_error,''),1000)
  where provider='mercadopago' and environment=p_environment and external_event_id=p_event_id;
  return found;
end;
$$;

revoke all on function public.edge_prepare_mercadopago_order_payment(uuid,text) from public,anon,authenticated;
revoke all on function public.edge_set_mercadopago_preference(uuid,text,text,text) from public,anon,authenticated;
revoke all on function public.edge_lookup_mercadopago_payment(text) from public,anon,authenticated;
revoke all on function public.edge_record_mercadopago_webhook(text,text,text,jsonb) from public,anon,authenticated;
revoke all on function public.edge_finish_mercadopago_webhook(text,text,text,text) from public,anon,authenticated;
grant execute on function public.edge_prepare_mercadopago_order_payment(uuid,text) to service_role;
grant execute on function public.edge_set_mercadopago_preference(uuid,text,text,text) to service_role;
grant execute on function public.edge_lookup_mercadopago_payment(text) to service_role;
grant execute on function public.edge_record_mercadopago_webhook(text,text,text,jsonb) to service_role;
grant execute on function public.edge_finish_mercadopago_webhook(text,text,text,text) to service_role;
