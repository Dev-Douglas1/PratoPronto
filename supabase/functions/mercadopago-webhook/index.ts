import { createClient } from "npm:@supabase/supabase-js@2.57.4";

const supabaseUrl=Deno.env.get("SUPABASE_URL")!;
const serviceRoleKey=Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const admin=createClient(supabaseUrl,serviceRoleKey,{auth:{persistSession:false,autoRefreshToken:false}});
const headers={"Access-Control-Allow-Origin":"*","Access-Control-Allow-Headers":"content-type, x-signature, x-request-id","Access-Control-Allow-Methods":"POST, OPTIONS","Content-Type":"application/json","Cache-Control":"no-store","X-Content-Type-Options":"nosniff"};
const json=(body:unknown,status=200)=>new Response(JSON.stringify(body),{status,headers});
const equal=(a:string,b:string)=>{if(a.length!==b.length)return false;let diff=0;for(let i=0;i<a.length;i++)diff|=a.charCodeAt(i)^b.charCodeAt(i);return diff===0;};
async function hmac(secret:string,message:string){
  const key=await crypto.subtle.importKey("raw",new TextEncoder().encode(secret),{name:"HMAC",hash:"SHA-256"},false,["sign"]);
  return Array.from(new Uint8Array(await crypto.subtle.sign("HMAC",key,new TextEncoder().encode(message)))).map(v=>v.toString(16).padStart(2,"0")).join("");
}
const cents=(v:unknown)=>{const n=Number(v);if(!Number.isFinite(n)||n<0)throw new Error("Valor do pagamento inválido.");return Math.round(n*100);};

Deno.serve(async(request)=>{
  if(request.method==="OPTIONS")return new Response(null,{headers});
  if(request.method!=="POST")return json({error:"Use POST."},405);
  const secret=Deno.env.get("MERCADOPAGO_WEBHOOK_SECRET")||"";
  if(secret.length<16)return json({error:"Webhook Mercado Pago não configurado."},503);
  let body:any;try{const raw=await request.text();if(raw.length>64000)return json({error:"Payload muito grande."},413);body=JSON.parse(raw);}catch{return json({error:"JSON inválido."},400);}
  const requestUrl=new URL(request.url);
  const dataId=String(requestUrl.searchParams.get("data.id")||body?.data?.id||"").toLowerCase();
  const orderIdFromNotification=requestUrl.searchParams.get("order_id")||"";
  const eventType=String(body?.type||body?.topic||"unknown").slice(0,100);
  const isChargeback=eventType==="topic_chargebacks_wh"||eventType==="chargebacks";
  const signature=request.headers.get("x-signature")||"";
  const requestId=request.headers.get("x-request-id")||"";
  const parts=Object.fromEntries(signature.split(",").map(part=>part.trim().split("=",2)).filter(pair=>pair.length===2));
  if(!dataId||dataId.length>100||(!isChargeback&&(!orderIdFromNotification||!/^([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/i.test(orderIdFromNotification)))||!requestId||requestId.length>200||!parts.ts||!parts.v1)
    return json({error:"Assinatura ou identificadores ausentes."},401);
  const manifest="id:"+dataId+";request-id:"+requestId+";ts:"+parts.ts+";";
  const expected=await hmac(secret,manifest);
  if(!equal(expected,parts.v1.toLowerCase()))return json({error:"Assinatura inválida."},401);
  const environment=Deno.env.get("MERCADOPAGO_ENVIRONMENT")||"";
  if(!["sandbox","production"].includes(environment))return json({error:"Ambiente não configurado."},503);
  const eventId=requestId+":"+dataId;
  const recorded=await admin.rpc("edge_record_mercadopago_webhook",{p_event_id:eventId,p_event_type:eventType,p_environment:environment,
    p_payload:{type:eventType,action:typeof body?.action==="string"?body.action:null,dataId}});
  if(recorded.error)return json({error:"Não foi possível registrar o evento."},500);
  if(recorded.data===false)return json({received:true,duplicate:true});
  try{
    let local:any;
    let sellerAccount:any;
    let credentials:any;
    if(isChargeback){
      const paymentId=String(body?.data?.payment_id||"");
      if(!/^\\d{5,30}$/.test(paymentId))throw new Error("Notificação de chargeback sem payment_id válido.");
      const lookup=await admin.rpc("edge_lookup_mercadopago_payment",{p_provider_payment_id:paymentId});
      if(lookup.error||!lookup.data)throw new Error("Pagamento não localizado para conciliação do chargeback.");
      local=lookup.data;
      if(local.environment!==environment)throw new Error("Ambiente do chargeback diverge do ambiente configurado.");
      const {data:rows,error:secretError}=await admin.rpc("edge_get_gateway_secret",{p_restaurant_id:local.restaurantId,p_provider:"mercadopago",p_environment:environment});
      if(secretError)throw new Error("Não foi possível recuperar a conta conectada.");
      sellerAccount=Array.isArray(rows)?rows[0]:rows;
      try{credentials=JSON.parse(sellerAccount?.api_key||"");}catch{throw new Error("Credenciais OAuth inválidas.");}
      const chargebackResponse=await fetch("https://api.mercadopago.com/v1/chargebacks/"+encodeURIComponent(dataId),{
        headers:{Authorization:"Bearer "+credentials.access_token,"X-Caller-Id":String(sellerAccount.provider_account_id),Accept:"application/json"},
        signal:AbortSignal.timeout(20000)});
      const chargeback:any=await chargebackResponse.json().catch(()=>({}));
      if(!chargebackResponse.ok||!Array.isArray(chargeback.payments)||!chargeback.payments.map(String).includes(paymentId))
        throw new Error("Contestação não corresponde ao pagamento do restaurante.");
      const outcome=chargeback.coverage_applied===true?"won":chargeback.coverage_applied===false?"lost":"opened";
      const updated=await admin.rpc("edge_update_mercadopago_chargeback",{p_provider_payment_id:paymentId,p_outcome:outcome,
        p_payload:{chargebackId:dataId,coverageApplied:chargeback.coverage_applied??null,documentationStatus:chargeback.documentation_status||null}});
      if(updated.error)throw new Error("Não foi possível atualizar o ciclo de chargeback.");
      await admin.rpc("edge_finish_mercadopago_webhook",{p_event_id:eventId,p_environment:environment,p_status:"processed",p_error:null});
      return json({received:true,chargeback:outcome});
    }
    if(eventType!=="payment"&&body?.topic!=="payment"){
      await admin.rpc("edge_finish_mercadopago_webhook",{p_event_id:eventId,p_environment:environment,p_status:"ignored",p_error:null});
      return json({received:true,ignored:true});
    }
    const orderId=orderIdFromNotification;
    const lookup=await admin.rpc("edge_lookup_mercadopago_order",{p_order_id:orderId});
    if(lookup.error||!lookup.data)throw new Error("Pedido não localizado para conciliação.");
    local=lookup.data;
    if(local.environment!==environment)throw new Error("Ambiente do pagamento diverge do ambiente configurado.");
    const {data:rows,error:secretError}=await admin.rpc("edge_get_gateway_secret",{p_restaurant_id:local.restaurantId,p_provider:"mercadopago",p_environment:environment});
    if(secretError)throw new Error("Não foi possível recuperar a conta conectada.");
    sellerAccount=Array.isArray(rows)?rows[0]:rows;
    try{credentials=JSON.parse(sellerAccount?.api_key||"");}catch{throw new Error("Credenciais OAuth inválidas.");}
    const authPayment=await fetch("https://api.mercadopago.com/v1/payments/"+encodeURIComponent(dataId),{
      headers:{Authorization:"Bearer "+credentials.access_token,Accept:"application/json"},signal:AbortSignal.timeout(20000)});
    const authoritative:any=await authPayment.json().catch(()=>({}));
    if(!authPayment.ok||String(authoritative.collector_id)!==String(sellerAccount.provider_account_id)||
      String(authoritative.external_reference)!==String(local.orderId)||authoritative.currency_id!=="BRL")
      throw new Error("Pagamento não corresponde à conta ou ao pedido registrados.");
    const amount=cents(authoritative.transaction_amount);
    if(amount!==Number(local.grossAmountCents))throw new Error("Valor do pagamento diverge do total do pedido.");
    const providerPaymentId=String(authoritative.id);
    if(authoritative.status==="charged_back"||authoritative.status==="chargeback"){
      const chargeback=await admin.rpc("edge_mark_mercadopago_chargeback",{p_provider_payment_id:providerPaymentId,
        p_payload:{status:authoritative.status,status_detail:authoritative.status_detail||null}});
      if(chargeback.error)throw new Error("Não foi possível registrar o chargeback.");
      await admin.rpc("edge_finish_mercadopago_webhook",{p_event_id:eventId,p_environment:environment,p_status:"processed",p_error:null});
      return json({received:true,chargeback:true});
    }
    if(authoritative.status==="refunded"||cents(authoritative.transaction_amount_refunded||0)>=amount){
      const refunded=await admin.rpc("edge_finalize_mercadopago_refund",{p_order_id:orderId,p_provider_status:"refunded",
        p_provider_reference:providerPaymentId,p_error:null});
      if(refunded.error)throw new Error("Não foi possível conciliar o estorno.");
      await admin.rpc("edge_finish_mercadopago_webhook",{p_event_id:eventId,p_environment:environment,p_status:"processed",p_error:null});
      return json({received:true,refunded:true});
    }
    if(authoritative.status!=="approved"){
      await admin.rpc("edge_finish_mercadopago_webhook",{p_event_id:eventId,p_environment:environment,p_status:"processed",p_error:null});
      return json({received:true,paymentStatus:authoritative.status||"unknown"});
    }
    const setPayment=await admin.rpc("edge_set_mercadopago_provider_payment",{p_payment_id:local.paymentId,p_provider_payment_id:providerPaymentId,
      p_metadata:{collectorId:String(authoritative.collector_id),paymentStatus:authoritative.status}});
    if(setPayment.error)throw new Error("Não foi possível associar o pagamento ao pedido.");
    const net=authoritative.transaction_details?.net_received_amount;
    const netCents=net==null?amount:cents(net);
    const gatewayFee=Math.max(0,amount-netCents-Number(local.commissionCents||0));
    const marked=await admin.rpc("edge_mark_mercadopago_order_paid",{p_provider_payment_id:String(authoritative.id),p_amount_cents:amount,p_gateway_fee_cents:gatewayFee});
    if(marked.error)throw new Error("Não foi possível confirmar o pagamento no PratoPronto.");
    await admin.rpc("edge_finish_mercadopago_webhook",{p_event_id:eventId,p_environment:environment,p_status:"processed",p_error:null});
    return json({received:true,processed:true});
  }catch(error){
    const message=error instanceof Error?error.message:"Falha na conciliação.";
    await admin.rpc("edge_finish_mercadopago_webhook",{p_event_id:eventId,p_environment:environment,p_status:"failed",p_error:message});
    return json({error:"Evento recebido, mas a conciliação falhou. O Mercado Pago poderá reenviar."},500);
  }
});
