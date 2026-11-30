import { createClient } from "npm:@supabase/supabase-js@2.57.4";

const supabaseUrl=Deno.env.get("SUPABASE_URL")!;
const serviceRoleKey=Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const admin=createClient(supabaseUrl,serviceRoleKey,{auth:{persistSession:false,autoRefreshToken:false}});
const headers={"Access-Control-Allow-Origin":"*","Access-Control-Allow-Headers":"authorization, apikey, content-type, x-client-info","Access-Control-Allow-Methods":"POST, OPTIONS","Content-Type":"application/json","Cache-Control":"no-store"};
const json=(body:unknown,status=200)=>new Response(JSON.stringify(body),{status,headers});
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const cents=(v:unknown)=>{const n=Number(v);if(!Number.isFinite(n)||n<0)throw new Error("Valor financeiro inválido.");return Math.round(n*100);};

async function refreshCredentials(restaurantId:string,environment:string,account:any){
  let credentials:any;try{credentials=JSON.parse(account.api_key||"");}catch{throw new Error("Credenciais Mercado Pago inválidas. Reconecte a conta.");}
  const expiresAt=Date.parse(credentials.obtained_at||"")+(Number(credentials.expires_in||0)*1000);
  if(credentials.access_token&&Number.isFinite(expiresAt)&&expiresAt>Date.now()+5*60*1000)return credentials;
  if(!credentials.refresh_token)throw new Error("Conexão Mercado Pago expirada. Reconecte a conta.");
  const clientId=Deno.env.get("MERCADOPAGO_CLIENT_ID")||"",clientSecret=Deno.env.get("MERCADOPAGO_CLIENT_SECRET")||"";
  if(!clientId||!clientSecret)throw new Error("Credenciais da aplicação Mercado Pago não configuradas.");
  const response=await fetch("https://api.mercadopago.com/oauth/token",{method:"POST",headers:{"Content-Type":"application/json"},
    signal:AbortSignal.timeout(20000),body:JSON.stringify({client_id:clientId,client_secret:clientSecret,grant_type:"refresh_token",refresh_token:credentials.refresh_token,test_token:environment==="sandbox"?"true":"false"})});
  const token:any=await response.json().catch(()=>({}));
  if(!response.ok||!token.access_token||!token.refresh_token||String(token.user_id)!==String(account.provider_account_id))
    throw new Error("Não foi possível renovar a autorização Mercado Pago. Reconecte a conta.");
  credentials={access_token:token.access_token,refresh_token:token.refresh_token,public_key:token.public_key||credentials.public_key||null,
    user_id:String(token.user_id),expires_in:Number(token.expires_in||0),obtained_at:new Date().toISOString()};
  const stored=await admin.rpc("edge_store_gateway_secret",{p_restaurant_id:restaurantId,p_provider:"mercadopago",p_environment:environment,
    p_provider_account_id:String(token.user_id),p_wallet_id:String(token.user_id),p_api_key:JSON.stringify(credentials),
    p_onboarding_status:"active",p_metadata:{tokenType:token.token_type||"Bearer",scope:token.scope||null,tokenRefreshedAt:new Date().toISOString()}});
  if(stored.error)throw new Error("Token renovado, mas não foi possível persistir a rotação no Vault.");
  return credentials;
}

Deno.serve(async(request)=>{
  if(request.method==="OPTIONS")return new Response(null,{headers});
  if(request.method!=="POST")return json({error:{message:"Use POST."}},405);
  try{
    const bearer=request.headers.get("Authorization")?.match(/^Bearer\s+(.+)$/i)?.[1];
    if(!bearer)return json({error:{message:"Entre na sua conta para continuar."}},401);
    const {data:auth,error:authError}=await admin.auth.getUser(bearer);const user=auth?.user;
    if(authError||!user?.id||!user.email_confirmed_at)return json({error:{message:"Sessão inválida ou e-mail não confirmado."}},401);
    const raw=await request.text();if(raw.length>8000)return json({error:{message:"Solicitação muito grande."}},413);
    let body:any;try{body=JSON.parse(raw);}catch{return json({error:{message:"JSON inválido."}},400);}
    const orderId=body?.orderId;if(typeof orderId!=="string"||!uuid.test(orderId))return json({error:{message:"Pedido inválido."}},400);
    const environment=Deno.env.get("MERCADOPAGO_ENVIRONMENT")||"";
    if(!["sandbox","production"].includes(environment))return json({error:{message:"Mercado Pago não configurado."}},503);
    const {data:order,error:orderError}=await admin.from("orders").select("id,user_id,restaurant_id,payment_method,payment_status,status,total_cents,data").eq("id",orderId).maybeSingle();
    if(orderError||!order||order.user_id!==user.id)return json({error:{message:"Pedido não encontrado para esta conta."}},404);
    if(!["pix","credit_card"].includes(order.payment_method)||order.status!=="aguardando_pagamento"||order.payment_status!=="pending")
      return json({error:{message:"Pedido não está aguardando pagamento online."}},409);
    const preparedResult=await admin.rpc("edge_prepare_mercadopago_order_payment",{p_order_id:orderId,p_environment:environment});
    if(preparedResult.error)return json({error:{message:"Não foi possível reservar a tentativa de pagamento."}},409);
    const prepared=preparedResult.data;
    if(prepared?.inProgress)return json({error:{message:"Já existe uma tentativa em processamento. Aguarde a conciliação."}},409);
    const {data:accounts,error:accountError}=await admin.rpc("edge_get_gateway_secret",{p_restaurant_id:order.restaurant_id,p_provider:"mercadopago",p_environment:environment});
    if(accountError)return json({error:{message:"Conta Mercado Pago não está conectada."}},409);
    const account=Array.isArray(accounts)?accounts[0]:accounts;
    if(!account?.api_key||account.onboarding_status!=="active")return json({error:{message:"Conta Mercado Pago não está ativa."}},409);
    if(prepared.preferenceId){
      const url=environment==="sandbox"?(prepared.metadata?.sandboxCheckoutUrl||prepared.metadata?.checkoutUrl):prepared.metadata?.checkoutUrl;
      if(url)return json({orderId,paymentId:prepared.paymentId,status:prepared.status,checkoutUrl:url});
    }
    const credentials=await refreshCredentials(order.restaurant_id,environment,account);
    const amountCents=Number(prepared.amountCents||0),commissionCents=Number(prepared.commissionCents||0);
    if(!Number.isSafeInteger(amountCents)||amountCents<=0||commissionCents<0||commissionCents>=amountCents)
      return json({error:{message:"Valores do pedido ou da comissão inválidos."}},409);
    const base=Deno.env.get("APP_PUBLIC_URL")||"https://prato-pronto-tau.vercel.app";
    const webhookBase=Deno.env.get("MERCADOPAGO_WEBHOOK_URL")||supabaseUrl+"/functions/v1/mercadopago-webhook";
    const notificationUrl=webhookBase+"?order_id="+encodeURIComponent(orderId);
    const preference={
      items:[{id:orderId,title:"Pedido PratoPronto",description:"Pedido realizado pelo PratoPronto",currency_id:"BRL",quantity:1,unit_price:Number((amountCents/100).toFixed(2))}],
      external_reference:orderId,marketplace_fee:Number((commissionCents/100).toFixed(2)),
      notification_url:notificationUrl,
      back_urls:{success:base+"/pedido?orderId="+encodeURIComponent(orderId)+"&pagamento=sucesso",pending:base+"/pedido?orderId="+encodeURIComponent(orderId)+"&pagamento=pendente",failure:base+"/pedido?orderId="+encodeURIComponent(orderId)+"&pagamento=falhou"},
      auto_return:"approved",statement_descriptor:"PRATOPRONTO"
    };
    const response=await fetch("https://api.mercadopago.com/checkout/preferences",{method:"POST",
      headers:{"Authorization":"Bearer "+credentials.access_token,"Content-Type":"application/json","X-Idempotency-Key":"pratopronto:"+prepared.paymentId},
      signal:AbortSignal.timeout(25000),body:JSON.stringify(preference)});
    const created:any=await response.json().catch(()=>({}));
    if(!response.ok||typeof created.id!=="string"||typeof created.init_point!=="string")
      return json({error:{message:"Mercado Pago não criou o checkout. A tentativa foi preservada para conciliação."}},502);
    const saved=await admin.rpc("edge_set_mercadopago_preference",{p_payment_id:prepared.paymentId,p_preference_id:created.id,
      p_init_point:created.init_point,p_sandbox_init_point:created.sandbox_init_point||created.init_point});
    if(saved.error)return json({error:{message:"Checkout criado, mas não foi possível salvar a referência. Não crie outra cobrança; solicite conciliação."}},503);
    const checkoutUrl=environment==="sandbox"?(created.sandbox_init_point||created.init_point):created.init_point;
    return json({orderId,paymentId:prepared.paymentId,preferenceId:created.id,status:"pending",checkoutUrl},201);
  }catch(error){
    const message=error instanceof Error?error.message:"Não foi possível iniciar o checkout Mercado Pago.";
    return json({error:{message}},503);
  }
});
