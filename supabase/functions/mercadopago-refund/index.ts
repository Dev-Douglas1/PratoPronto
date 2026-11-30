import { createClient } from "npm:@supabase/supabase-js@2.57.4";
const url=Deno.env.get("SUPABASE_URL")!,serviceKey=Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const admin=createClient(url,serviceKey,{auth:{persistSession:false,autoRefreshToken:false}});
const headers={"Access-Control-Allow-Origin":"*","Access-Control-Allow-Headers":"authorization, apikey, content-type, x-client-info","Access-Control-Allow-Methods":"POST, OPTIONS","Content-Type":"application/json","Cache-Control":"no-store","X-Content-Type-Options":"nosniff"};
const json=(body:unknown,status=200)=>new Response(JSON.stringify(body),{status,headers});
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const cents=(v:unknown)=>{const n=Number(v);if(!Number.isFinite(n)||n<0)throw new Error("Valor financeiro inválido.");return Math.round(n*100);};
async function gateway(restaurantId:string,environment:string){
 const {data,error}=await admin.rpc("edge_get_gateway_secret",{p_restaurant_id:restaurantId,p_provider:"mercadopago",p_environment:environment});
 if(error)throw new Error("Não foi possível recuperar a credencial segura do restaurante.");
 const row=Array.isArray(data)?data[0]:data;let credentials:any;
 try{credentials=JSON.parse(row?.api_key||"");}catch{throw new Error("Credencial Mercado Pago inválida.");}
 if(row?.onboarding_status!=="active"||!credentials?.access_token)throw new Error("Conta Mercado Pago não está ativa.");
 return credentials.access_token as string;
}
async function mp(path:string,token:string,init:RequestInit={}){
 const response=await fetch("https://api.mercadopago.com"+path,{...init,signal:AbortSignal.timeout(25000),
  headers:{"Authorization":"Bearer "+token,"Content-Type":"application/json",...(init.headers||{})}});
 const body=await response.json().catch(()=>({}));
 if(!response.ok){const error=new Error("Mercado Pago recusou a operação financeira.") as Error&{status?:number};error.status=response.status;throw error;}
 return body;
}
async function finish(orderId:string,status:string,reference:string|null,error:string|null=null){
 const {data,error:rpcError}=await admin.rpc("edge_finalize_mercadopago_refund",{
  p_order_id:orderId,p_provider_status:status,p_provider_reference:reference,p_error:error});
 if(rpcError)throw new Error("Não foi possível atualizar o status financeiro do estorno.");
 return data;
}
Deno.serve(async request=>{
 if(request.method==="OPTIONS")return new Response(null,{headers});
 if(request.method!=="POST")return json({error:{message:"Use POST."}},405);
 try{
  const bearer=request.headers.get("Authorization")?.match(/^Bearer\\s+(.+)$/i)?.[1];
  if(!bearer)return json({error:{message:"Entre na sua conta."}},401);
  const {data:auth,error:authError}=await admin.auth.getUser(bearer);const user=auth?.user;
  if(authError||!user?.id||!user.email_confirmed_at)return json({error:{message:"Sessão inválida ou e-mail não confirmado."}},401);
  const raw=await request.text();if(raw.length>8000)return json({error:{message:"Solicitação muito grande."}},413);
  let body:any;try{body=JSON.parse(raw);}catch{return json({error:{message:"JSON inválido."}},400);}
  const orderId=body?.orderId;if(typeof orderId!=="string"||!uuid.test(orderId))return json({error:{message:"Pedido inválido."}},400);
  const {data:prepared,error:prepareError}=await admin.rpc("edge_prepare_mercadopago_refund",{p_order_id:orderId,p_actor_id:user.id});
  if(prepareError)return json({error:{message:"A solicitação não está aprovada para cancelamento ou estorno."}},409);
  if(prepared?.noPayment||prepared?.alreadyRefunded)return json({status:prepared.status||"cancelado_sem_cobranca",completed:true});
  if(!prepared?.providerPaymentId||!prepared?.restaurantId||!prepared?.environment)return json({status:"aguardando_referencia",processing:true},202);
  const token=await gateway(prepared.restaurantId,prepared.environment),paymentId=encodeURIComponent(prepared.providerPaymentId);
  const current=await mp("/v1/payments/"+paymentId,token);
  if(String(current.external_reference)!==orderId)throw new Error("A referência do pagamento não corresponde ao pedido.");
  const total=cents(current.transaction_amount),refunded=cents(current.transaction_amount_refunded||0);
  if(current.status==="refunded"||(total>0&&refunded>=total))
    return json({...await finish(orderId,"refunded",prepared.providerPaymentId),reconciled:true});
  if(current.status==="charged_back"||current.status==="chargeback")
    return json({error:{message:"Pagamento em chargeback; o estorno automático foi bloqueado."}},409);
  if(prepared.inProgress){
    if(current.status==="cancelled")return json(await finish(orderId,"cancelled",prepared.providerPaymentId));
    return json({status:"estorno_em_processamento",processing:true},202);
  }
  if(prepared.action==="cancel"){
    if(!["pending","in_process","authorized"].includes(current.status))
      return json({error:{message:"O status atual não permite cancelar a cobrança."}},409);
    await mp("/v1/payments/"+paymentId,token,{method:"PUT",body:JSON.stringify({status:"cancelled"})});
    const refreshed=await mp("/v1/payments/"+paymentId,token);
    if(refreshed.status==="cancelled")return json(await finish(orderId,"cancelled",prepared.providerPaymentId));
    return json(await finish(orderId,"processing",prepared.providerPaymentId),202);
  }
  if(!["approved","partially_refunded"].includes(current.status))
    return json({error:{message:"O pagamento não está aprovado para estorno."}},409);
  if(total<=0)throw new Error("Valor original do pagamento inválido.");
  const refund=await mp("/v1/payments/"+paymentId+"/refunds",token,{
    method:"POST",headers:{"X-Idempotency-Key":"pratopronto-refund:"+prepared.paymentId},
    body:JSON.stringify({amount:Number((total/100).toFixed(2))})
  });
  const refreshed=await mp("/v1/payments/"+paymentId,token);
  const refundedNow=cents(refreshed.transaction_amount_refunded||0);
  if(refreshed.status==="refunded"||refundedNow>=total)
    return json({...await finish(orderId,"refunded",String(refund.id||prepared.providerPaymentId)),completed:true});
  return json({...await finish(orderId,"processing",String(refund.id||prepared.providerPaymentId)),processing:true},202);
 }catch(error){
  const status=(error as any)?.status;
  if(status&&status>=400&&status<500)return json({error:{message:"Mercado Pago recusou o estorno. Verifique a solicitação antes de tentar novamente."}},422);
  return json({error:{message:error instanceof Error?error.message:"Não foi possível processar o estorno."}},503);
 }
});
