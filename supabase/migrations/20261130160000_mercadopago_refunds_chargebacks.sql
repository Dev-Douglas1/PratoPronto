-- Idempotent Mercado Pago refund preparation/finalization and chargeback state.
create or replace function public.edge_prepare_mercadopago_refund(p_order_id uuid,p_actor_id uuid)
returns jsonb language plpgsql security definer set search_path = ''
as $$
declare rr public.refund_requests; p private.payments; o public.orders; actor_role text; action text;
begin
  if coalesce(auth.jwt()->>'role','')<>'service_role' then raise exception 'Acesso restrito ao backend financeiro.' using errcode='42501'; end if;
  select * into o from public.orders where id=p_order_id for update;
  if o.id is null then raise exception 'Pedido não encontrado.'; end if;
  actor_role:=private.restaurant_role(o.restaurant_id,p_actor_id);
  if actor_role not in ('owner','admin','attendant') then raise exception 'Sem permissão para reprocessar o estorno.'; end if;
  select * into rr from public.refund_requests where id=p_order_id for update;
  if rr.id is null or rr.status not in ('aprovado_aguardando_estorno','aprovado_aguardando_cancelamento',
    'estorno_em_processamento','cancelamento_em_processamento','falha_estorno','falha_cancelamento') then
    raise exception 'Solicitação não está aprovada para ação financeira.';
  end if;
  select * into p from private.payments where order_id=p_order_id and purpose='order' and provider='mercadopago'
    order by created_at desc limit 1 for update;
  if p.id is null then
    if rr.status='aprovado_aguardando_cancelamento' then
      update public.orders set payment_status='cancelado_sem_cobranca',
        data=jsonb_set(coalesce(data,'{}'::jsonb),'{pagamento,status}','"cancelado_sem_cobranca"'::jsonb,true),updated_at=now()
      where id=p_order_id;
      update public.refund_requests set status='cancelado_sem_cobranca',
        data=coalesce(data,'{}'::jsonb)||jsonb_build_object('status','cancelado_sem_cobranca','cancelamentoEm',now()),updated_at=now()
      where id=p_order_id;
      return jsonb_build_object('noPayment',true,'status','cancelado_sem_cobranca');
    end if;
    raise exception 'Pagamento Mercado Pago não encontrado para o pedido.';
  end if;
  if p.status='refunded' then return jsonb_build_object('alreadyRefunded',true,'status','reembolsado'); end if;
  if p.status='chargeback' then raise exception 'Pagamento está em contestação/chargeback; não processe estorno automático.'; end if;
  if p.provider_payment_id is null then return jsonb_build_object('inProgress',true,'status','aguardando_referencia'); end if;
  if p.metadata->>'refundStatus' in ('initiated','processing') then
    return jsonb_build_object('inProgress',true,'providerPaymentId',p.provider_payment_id,
      'restaurantId',p.restaurant_id,'environment',p.environment,'action',p.metadata->>'refundAction');
  end if;
  if p.status in ('failed','cancelled') then
    update public.orders set payment_status='cancelado_sem_cobranca',
      data=jsonb_set(coalesce(data,'{}'::jsonb),'{pagamento,status}','"cancelado_sem_cobranca"'::jsonb,true),updated_at=now()
    where id=p_order_id;
    update public.refund_requests set status='cancelado_sem_cobranca',
      data=coalesce(data,'{}'::jsonb)||jsonb_build_object('status','cancelado_sem_cobranca','cancelamentoEm',now()),updated_at=now()
    where id=p_order_id;
    return jsonb_build_object('noPayment',true,'status','cancelado_sem_cobranca');
  end if;
  if p.status in ('paid','partially_refunded') then action:='refund';
  elsif p.status in ('pending','awaiting_payment','authorized') then action:='cancel';
  else raise exception 'Status do pagamento não permite cancelamento ou estorno automático.'; end if;
  update private.payments set metadata=coalesce(metadata,'{}'::jsonb)||jsonb_build_object(
    'refundStatus','initiated','refundAction',action,'refundStartedAt',now()),updated_at=now() where id=p.id;
  return jsonb_build_object('paymentId',p.id,'providerPaymentId',p.provider_payment_id,
    'restaurantId',p.restaurant_id,'environment',p.environment,'action',action,
    'amountCents',p.gross_amount_cents,'reason',coalesce(rr.data->>'motivo','Estorno aprovado pelo PratoPronto'),
    'inProgress',false);
end;
$$;

create or replace function public.edge_finalize_mercadopago_refund(
  p_order_id uuid,p_provider_status text,p_provider_reference text default null,p_error text default null
) returns jsonb language plpgsql security definer set search_path = ''
as $$
declare p private.payments; sp private.payment_splits; jid uuid; credit_account text; request_status text;
begin
  if coalesce(auth.jwt()->>'role','')<>'service_role' then raise exception 'Acesso restrito ao backend financeiro.' using errcode='42501'; end if;
  if p_provider_status not in ('refunded','processing','failed','cancelled') then raise exception 'Status de estorno inválido.'; end if;
  select * into p from private.payments where order_id=p_order_id and purpose='order' and provider='mercadopago'
    order by created_at desc limit 1 for update;
  if p.id is null then raise exception 'Pagamento Mercado Pago não encontrado.'; end if;
  if p_provider_status='refunded' then
    if p.status='refunded' then return jsonb_build_object('status','reembolsado','duplicate',true); end if;
    update private.payments set status='refunded',refunded_at=now(),
      metadata=coalesce(metadata,'{}'::jsonb)||jsonb_build_object('refundStatus','refunded',
        'refundProviderReference',p_provider_reference,'refundCompletedAt',now()),updated_at=now() where id=p.id;
    update public.orders set payment_status='refunded',
      data=jsonb_set(jsonb_set(coalesce(data,'{}'::jsonb),'{pagamento,status}','"refunded"'::jsonb,true),
        '{pagamento,estornadoEm}',to_jsonb(now()),true),updated_at=now() where id=p_order_id;
    update public.refund_requests set status='reembolsado',
      data=coalesce(data,'{}'::jsonb)||jsonb_build_object('status','reembolsado','estornoEm',now(),'referenciaEstorno',p_provider_reference),
      updated_at=now() where id=p_order_id;
    select * into sp from private.payment_splits where payment_id=p.id and recipient_type='platform' for update;
    if p.platform_commission_cents>0 and sp.id is not null then
      credit_account:=case when sp.status='done' then 'platform_cash' else 'mercadopago_split_receivable' end;
      insert into private.financial_journals(event_type,source_type,source_id,idempotency_key,metadata)
      values('payment_refunded','payment',p.id::text,'mercadopago-refund:'||p.id::text,
        jsonb_build_object('orderId',p_order_id,'providerPaymentId',p.provider_payment_id,'amountCents',p.gross_amount_cents))
      on conflict(idempotency_key) do nothing returning id into jid;
      if jid is not null then
        insert into private.financial_ledger(journal_id,line_no,account_code,restaurant_id,debit_cents,credit_cents,description)
        values
          (jid,1,'platform_commission_revenue',p.restaurant_id,p.platform_commission_cents,0,'Estorno da comissão do pedido'),
          (jid,2,credit_account,p.restaurant_id,0,p.platform_commission_cents,'Reversão da comissão após estorno Mercado Pago');
      end if;
      update private.payment_splits set status='reversed',reversed_at=now(),updated_at=now()
      where id=sp.id and status in ('pending','awaiting_credit','done');
    end if;
    insert into public.order_events(order_id,data)
    values(p_order_id,jsonb_build_object('status','cancelado','kind','payment_refunded','provider','mercadopago','at',now()));
    return jsonb_build_object('status','reembolsado','duplicate',false);
  elsif p_provider_status='processing' then
    request_status:=case when p.metadata->>'refundAction'='cancel' then 'cancelamento_em_processamento' else 'estorno_em_processamento' end;
    update private.payments set metadata=coalesce(metadata,'{}'::jsonb)||jsonb_build_object(
      'refundStatus','processing','refundProviderReference',p_provider_reference),updated_at=now() where id=p.id;
    update public.refund_requests set status=request_status,
      data=coalesce(data,'{}'::jsonb)||jsonb_build_object('status',request_status,'estornoAtualizadoEm',now()),updated_at=now()
    where id=p_order_id;
    update public.orders set payment_status=request_status,
      data=jsonb_set(coalesce(data,'{}'::jsonb),'{pagamento,status}',to_jsonb(request_status),true),updated_at=now()
    where id=p_order_id;
    return jsonb_build_object('status',request_status);
  elsif p_provider_status='failed' then
    request_status:=case when p.metadata->>'refundAction'='cancel' then 'falha_cancelamento' else 'falha_estorno' end;
    update private.payments set metadata=coalesce(metadata,'{}'::jsonb)||jsonb_build_object(
      'refundStatus','failed','refundError',left(coalesce(p_error,'Falha no provedor.'),500)),updated_at=now() where id=p.id;
    update public.refund_requests set status=request_status,
      data=coalesce(data,'{}'::jsonb)||jsonb_build_object('status',request_status,'erroEstorno',left(coalesce(p_error,''),500)),updated_at=now()
    where id=p_order_id;
    update public.orders set payment_status=request_status,
      data=jsonb_set(coalesce(data,'{}'::jsonb),'{pagamento,status}',to_jsonb(request_status),true),updated_at=now()
    where id=p_order_id;
    return jsonb_build_object('status',request_status);
  else
    update private.payments set status='cancelled',
      metadata=coalesce(metadata,'{}'::jsonb)||jsonb_build_object('refundStatus','cancelled','refundProviderReference',p_provider_reference),
      updated_at=now() where id=p.id;
    update public.orders set payment_status='cancelado_sem_cobranca',
      data=jsonb_set(coalesce(data,'{}'::jsonb),'{pagamento,status}','"cancelado_sem_cobranca"'::jsonb,true),updated_at=now()
    where id=p_order_id;
    update public.refund_requests set status='cancelado_sem_cobranca',
      data=coalesce(data,'{}'::jsonb)||jsonb_build_object('status','cancelado_sem_cobranca','cancelamentoEm',now()),updated_at=now()
    where id=p_order_id;
    return jsonb_build_object('status','cancelado_sem_cobranca');
  end if;
end;
$$;

create or replace function public.edge_mark_mercadopago_chargeback(p_provider_payment_id text,p_payload jsonb default '{}'::jsonb)
returns jsonb language plpgsql security definer set search_path = ''
as $$
declare p private.payments; o public.orders; jid uuid;
begin
  if coalesce(auth.jwt()->>'role','')<>'service_role' then raise exception 'Acesso restrito ao backend financeiro.' using errcode='42501'; end if;
  select * into p from private.payments where provider='mercadopago' and provider_payment_id=p_provider_payment_id for update;
  if p.id is null then raise exception 'Pagamento Mercado Pago não encontrado para chargeback.'; end if;
  if p.status='chargeback' then return jsonb_build_object('status','chargeback','duplicate',true); end if;
  update private.payments set status='chargeback',
    metadata=coalesce(metadata,'{}'::jsonb)||jsonb_build_object('chargebackStatus','opened','chargebackPayload',coalesce(p_payload,'{}'::jsonb),'chargebackAt',now()),
    updated_at=now() where id=p.id;
  if p.order_id is not null then
    update public.orders set payment_status='chargeback',
      data=jsonb_set(coalesce(data,'{}'::jsonb),'{pagamento,status}','"chargeback"'::jsonb,true),updated_at=now()
    where id=p.order_id;
    insert into public.order_events(order_id,data)
    values(p.order_id,jsonb_build_object('kind','chargeback_opened','provider','mercadopago','at',now()));
  end if;
  insert into private.financial_journals(event_type,source_type,source_id,idempotency_key,metadata)
  values('chargeback_opened','chargeback',p.id::text,'mercadopago-chargeback:'||p.id::text,
    jsonb_build_object('orderId',p.order_id,'providerPaymentId',p_provider_payment_id))
  on conflict(idempotency_key) do nothing returning id into jid;
  if jid is not null then
    insert into private.financial_ledger(journal_id,line_no,account_code,restaurant_id,debit_cents,credit_cents,description)
    values
      (jid,1,'chargeback_loss',p.restaurant_id,p.gross_amount_cents,0,'Contestação de pagamento Mercado Pago'),
      (jid,2,'mercadopago_receivable',p.restaurant_id,0,p.gross_amount_cents,'Valor contestado Mercado Pago');
  end if;
  return jsonb_build_object('status','chargeback','duplicate',false);
end;
$$;

revoke all on function public.edge_prepare_mercadopago_refund(uuid,uuid) from public,anon,authenticated;
revoke all on function public.edge_finalize_mercadopago_refund(uuid,text,text,text) from public,anon,authenticated;
revoke all on function public.edge_mark_mercadopago_chargeback(text,jsonb) from public,anon,authenticated;
grant execute on function public.edge_prepare_mercadopago_refund(uuid,uuid) to service_role;
grant execute on function public.edge_finalize_mercadopago_refund(uuid,text,text,text) to service_role;
grant execute on function public.edge_mark_mercadopago_chargeback(text,jsonb) to service_role;
