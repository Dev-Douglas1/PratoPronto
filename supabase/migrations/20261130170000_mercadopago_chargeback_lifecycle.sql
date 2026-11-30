-- Reconcile Mercado Pago chargeback lifecycle (opened / won / lost).
create or replace function public.edge_update_mercadopago_chargeback(
  p_provider_payment_id text,p_outcome text,p_payload jsonb default '{}'::jsonb
) returns jsonb language plpgsql security definer set search_path = ''
as $$
declare p private.payments; jid uuid; target_status text; event_name text; idempotency text;
begin
  if coalesce(auth.jwt()->>'role','')<>'service_role' then raise exception 'Acesso restrito ao backend financeiro.' using errcode='42501'; end if;
  if p_outcome not in ('opened','won','lost') then raise exception 'Resultado de chargeback inválido.'; end if;
  select * into p from private.payments where provider='mercadopago' and provider_payment_id=p_provider_payment_id for update;
  if p.id is null then raise exception 'Pagamento Mercado Pago não encontrado para chargeback.'; end if;
  if p_outcome='opened' then
    if p.status='chargeback' then return jsonb_build_object('status','chargeback','duplicate',true); end if;
    target_status:='chargeback';event_name:='chargeback_opened';idempotency:='mercadopago-chargeback-opened:'||p.id::text;
  elsif p_outcome='won' then
    if p.status<>'chargeback' then return jsonb_build_object('status',p.status,'duplicate',true); end if;
    target_status:='paid';event_name:='chargeback_won';idempotency:='mercadopago-chargeback-won:'||p.id::text;
  else
    if p.status='chargeback' and p.metadata->>'chargebackOutcome'='lost' then
      return jsonb_build_object('status','chargeback','duplicate',true);
    end if;
    target_status:='chargeback';event_name:='chargeback_lost';idempotency:='mercadopago-chargeback-lost:'||p.id::text;
  end if;
  update private.payments set status=target_status,
    metadata=coalesce(metadata,'{}'::jsonb)||jsonb_build_object('chargebackOutcome',p_outcome,
      'chargebackPayload',coalesce(p_payload,'{}'::jsonb),'chargebackUpdatedAt',now()),updated_at=now()
  where id=p.id;
  if p.order_id is not null then
    update public.orders set payment_status=target_status,
      data=jsonb_set(coalesce(data,'{}'::jsonb),'{pagamento,status}',to_jsonb(target_status),true),updated_at=now()
    where id=p.order_id;
    insert into public.order_events(order_id,data)
    values(p.order_id,jsonb_build_object('kind',event_name,'provider','mercadopago','at',now()));
  end if;
  insert into private.financial_journals(event_type,source_type,source_id,idempotency_key,metadata)
  values(event_name,'chargeback',p.id::text,idempotency,
    jsonb_build_object('orderId',p.order_id,'providerPaymentId',p_provider_payment_id,'outcome',p_outcome))
  on conflict(idempotency_key) do nothing returning id into jid;
  if jid is not null then
    if p_outcome='opened' then
      insert into private.financial_ledger(journal_id,line_no,account_code,restaurant_id,debit_cents,credit_cents,description)
      values
        (jid,1,'chargeback_loss',p.restaurant_id,p.gross_amount_cents,0,'Contestação aberta Mercado Pago'),
        (jid,2,'mercadopago_receivable',p.restaurant_id,0,p.gross_amount_cents,'Valor contestado Mercado Pago');
    elsif p_outcome='won' then
      insert into private.financial_ledger(journal_id,line_no,account_code,restaurant_id,debit_cents,credit_cents,description)
      values
        (jid,1,'mercadopago_receivable',p.restaurant_id,p.gross_amount_cents,0,'Reversão de chargeback ganha Mercado Pago'),
        (jid,2,'chargeback_loss',p.restaurant_id,0,p.gross_amount_cents,'Recuperação de chargeback Mercado Pago');
    else
      insert into private.financial_ledger(journal_id,line_no,account_code,restaurant_id,debit_cents,credit_cents,description)
      values
        (jid,1,'chargeback_expense',p.restaurant_id,p.gross_amount_cents,0,'Reclassificação de chargeback perdido Mercado Pago'),
        (jid,2,'chargeback_loss',p.restaurant_id,0,p.gross_amount_cents,'Baixa da provisão de chargeback Mercado Pago');
    end if;
  end if;
  return jsonb_build_object('status',target_status,'outcome',p_outcome,'duplicate',false);
end;
$$;
revoke all on function public.edge_update_mercadopago_chargeback(text,text,jsonb) from public,anon,authenticated;
grant execute on function public.edge_update_mercadopago_chargeback(text,text,jsonb) to service_role;
