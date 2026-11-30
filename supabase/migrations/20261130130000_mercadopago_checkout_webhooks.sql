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
        'preferenceId',p.metadata->>'preferenceId','metadata',p.metadata,'status',p.status,'amountCents',p.gross_amount_cents);
    end if;
    if p.metadata ? 'preferenceId' and p.status='awaiting_payment' then
      return jsonb_build_object('paymentId',p.id,'created',false,'inProgress',false,
        'preferenceId',p.metadata->>'preferenceId','metadata',p.metadata,'status',p.status,'amountCents',p.gross_amount_cents);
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

create or replace function public.edge_set_mercadopago_provider_payment(
  p_payment_id uuid,p_provider_payment_id text,p_metadata jsonb default '{}'::jsonb
) returns boolean
language plpgsql security definer set search_path = ''
as $$
begin
  if coalesce(auth.jwt()->>'role','')<>'service_role' then
    raise exception 'Acesso restrito ao backend financeiro.' using errcode='42501';
  end if;
  if coalesce(length(p_provider_payment_id),0)<5 then raise exception 'Identificador de pagamento inválido.'; end if;
  update private.payments set provider_payment_id=p_provider_payment_id,status='awaiting_payment',
    metadata=coalesce(metadata,'{}'::jsonb)||coalesce(p_metadata,'{}'::jsonb),updated_at=now()
  where id=p_payment_id and provider='mercadopago'
    and (provider_payment_id is null or provider_payment_id=p_provider_payment_id);
  return found;
end;
$$;

create or replace function public.edge_mark_mercadopago_order_paid(
  p_provider_payment_id text,p_amount_cents bigint,p_gateway_fee_cents bigint default 0
) returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare p private.payments; o public.orders; jid uuid;
begin
  if coalesce(auth.jwt()->>'role','')<>'service_role' then
    raise exception 'Acesso restrito ao backend financeiro.' using errcode='42501';
  end if;
  select * into p from private.payments where provider='mercadopago'
    and provider_payment_id=p_provider_payment_id for update;
  if p.id is null or p.order_id is null then raise exception 'Pagamento de pedido não encontrado.'; end if;
  if p_amount_cents<>p.gross_amount_cents then raise exception 'Valor confirmado diverge do pedido.'; end if;
  if p.status='paid' then return jsonb_build_object('status','paid','duplicate',true); end if;
  select * into o from public.orders where id=p.order_id for update;
  if o.id is null or o.payment_method not in ('pix','credit_card') then
    raise exception 'Pedido incompatível com pagamento online.';
  end if;
  update private.payments set status='paid',paid_at=now(),
    gateway_fee_cents=greatest(0,p_gateway_fee_cents),
    restaurant_net_cents=greatest(0,gross_amount_cents-platform_commission_cents-greatest(0,p_gateway_fee_cents)),
    updated_at=now() where id=p.id;
  update public.orders set payment_status='paid',
    status=case when status='aguardando_pagamento' then 'confirmado' else status end,
    data=jsonb_set(jsonb_set(data,'{pagamento,status}','"paid"'::jsonb,true),
      '{pagamento,referencia}',to_jsonb(p_provider_payment_id),true),
    updated_at=now() where id=o.id;
  insert into public.order_events(order_id,data)
  values(o.id,jsonb_build_object('status','confirmado','kind','payment_received','provider','mercadopago','at',now()));
  if p.platform_commission_cents>0 then
    insert into private.financial_journals(event_type,source_type,source_id,idempotency_key,metadata)
    values('online_order_paid','payment',p.id::text,'mercadopago-order-commission:'||p.id::text,
      jsonb_build_object('orderId',o.id,'providerPaymentId',p_provider_payment_id,'commissionBaseCents',p.commission_base_cents))
    on conflict(idempotency_key) do nothing returning id into jid;
    if jid is not null then
      insert into private.financial_ledger(journal_id,line_no,account_code,restaurant_id,debit_cents,credit_cents,description)
      values
        (jid,1,'mercadopago_split_receivable',o.restaurant_id,p.platform_commission_cents,0,'Comissão de marketplace Mercado Pago'),
        (jid,2,'platform_commission_revenue',o.restaurant_id,0,p.platform_commission_cents,'Receita de comissão do pedido online');
    end if;
    insert into private.payment_splits(payment_id,restaurant_id,recipient_type,provider,provider_recipient_id,
      amount_cents,status,processing_fee_responsibility)
    values(p.id,o.restaurant_id,'platform','mercadopago',p.metadata->>'platformAccountId',
      p.platform_commission_cents,'awaiting_credit','restaurant')
    on conflict(payment_id,recipient_type) do nothing;
  end if;
  return jsonb_build_object('status','paid','duplicate',false);
end;
$$;

revoke all on function public.edge_set_mercadopago_provider_payment(uuid,text,jsonb) from public,anon,authenticated;
revoke all on function public.edge_mark_mercadopago_order_paid(text,bigint,bigint) from public,anon,authenticated;
grant execute on function public.edge_set_mercadopago_provider_payment(uuid,text,jsonb) to service_role;
grant execute on function public.edge_mark_mercadopago_order_paid(text,bigint,bigint) to service_role;

create or replace function public.edge_lookup_mercadopago_order(p_order_id uuid)
returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
declare p private.payments;
begin
  if coalesce(auth.jwt()->>'role','')<>'service_role' then
    raise exception 'Acesso restrito ao backend financeiro.' using errcode='42501';
  end if;
  select * into p from private.payments where provider='mercadopago' and order_id=p_order_id limit 1;
  if p.id is null then return null; end if;
  return jsonb_build_object('paymentId',p.id,'orderId',p.order_id,'restaurantId',p.restaurant_id,
    'environment',p.environment,'grossAmountCents',p.gross_amount_cents,'status',p.status,
    'providerPaymentId',p.provider_payment_id,'preferenceId',p.metadata->>'preferenceId');
end;
$$;
revoke all on function public.edge_lookup_mercadopago_order(uuid) from public,anon,authenticated;
grant execute on function public.edge_lookup_mercadopago_order(uuid) to service_role;
