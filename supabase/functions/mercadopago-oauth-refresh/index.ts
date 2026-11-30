import { createClient } from "npm:@supabase/supabase-js@2.57.4";

const url=Deno.env.get("SUPABASE_URL")!;
const serviceKey=Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const admin=createClient(url,serviceKey,{auth:{persistSession:false,autoRefreshToken:false}});
const headers={"Access-Control-Allow-Origin":"*","Access-Control-Allow-Headers":"authorization, apikey, content-type, x-client-info","Access-Control-Allow-Methods":"POST, OPTIONS","Content-Type":"application/json","Cache-Control":"no-store"};
const json=(body:unknown,status=200)=>new Response(JSON.stringify(body),{status,headers});
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

Deno.serve(async(request)=>{
  if(request.method==="OPTIONS") return new Response(null,{headers});
  if(request.method!=="POST") return json({error:{message:"Use POST."}},405);
  try{
    const bearer=request.headers.get("Authorization")?.match(/^Bearer\s+(.+)$/i)?.[1];
    if(!bearer) return json({error:{message:"Entre na sua conta."}},401);
    const {data:auth,error:authError}=await admin.auth.getUser(bearer);
    const user=auth?.user;
    if(authError||!user?.id||!user.email_confirmed_at) return json({error:{message:"Sessão inválida ou e-mail não confirmado."}},401);
    const raw=await request.text();
    if(raw.length>4000) return json({error:{message:"Solicitação muito grande."}},413);
    let body:any; try{body=JSON.parse(raw);}catch{return json({error:{message:"JSON inválido."}},400);}
    const restaurantId=body?.restaurantId;
    if(typeof restaurantId!=="string"||!uuid.test(restaurantId)) return json({error:{message:"Empresa inválida."}},400);
    const environment=Deno.env.get("MERCADOPAGO_ENVIRONMENT")||"";
    const clientId=Deno.env.get("MERCADOPAGO_CLIENT_ID")||"";
    const clientSecret=Deno.env.get("MERCADOPAGO_CLIENT_SECRET")||"";
    if(!["sandbox","production"].includes(environment)||!clientId||!clientSecret) return json({error:{message:"Integração Mercado Pago não configurada."}},503);
    const {data:membership}=await admin.from("restaurant_members").select("role,active").eq("restaurante_id",restaurantId).eq("profile_id",user.id).eq("active",true).maybeSingle();
    if(!membership||membership.role!=="owner") return json({error:{message:"Somente o proprietário pode renovar a conexão."}},403);
    const {data:rows,error:secretError}=await admin.rpc("edge_get_gateway_secret",{p_restaurant_id:restaurantId,p_provider:"mercadopago",p_environment:environment});
    if(secretError) return json({error:{message:"Não foi possível recuperar a conexão segura."}},503);
    const saved=Array.isArray(rows)?rows[0]:rows;
    let credentials:any; try{credentials=JSON.parse(saved?.api_key||"");}catch{return json({error:{message:"Credenciais armazenadas inválidas. Reconecte a conta."}},409);}
    if(typeof credentials?.refresh_token!=="string"||credentials.refresh_token.length<20) return json({error:{message:"Refresh token ausente. Reconecte a conta Mercado Pago."}},409);
    const response=await fetch("https://api.mercadopago.com/oauth/token",{
      method:"POST",headers:{"Content-Type":"application/json","Accept":"application/json"},signal:AbortSignal.timeout(20000),
      body:JSON.stringify({client_id:clientId,client_secret:clientSecret,grant_type:"refresh_token",refresh_token:credentials.refresh_token,test_token:environment==="sandbox"?"true":"false"})
    });
    const token:any=await response.json().catch(()=>({}));
    if(!response.ok||typeof token.access_token!=="string"||typeof token.refresh_token!=="string"||String(token.user_id)!==String(saved.provider_account_id)){
      return json({error:{message:"O Mercado Pago recusou a renovação. Reconecte a conta pelo painel."}},502);
    }
    const next=JSON.stringify({access_token:token.access_token,refresh_token:token.refresh_token,public_key:token.public_key||credentials.public_key||null,user_id:String(token.user_id),expires_in:Number(token.expires_in||0),obtained_at:new Date().toISOString()});
    const {error:storeError}=await admin.rpc("edge_store_gateway_secret",{
      p_restaurant_id:restaurantId,p_provider:"mercadopago",p_environment:environment,
      p_provider_account_id:String(token.user_id),p_wallet_id:String(token.user_id),p_api_key:next,
      p_onboarding_status:"active",p_metadata:{...(saved.metadata||{}),tokenType:token.token_type||"Bearer",scope:token.scope||null,tokenRefreshedAt:new Date().toISOString()}
    });
    if(storeError) return json({error:{message:"O token foi renovado, mas não foi possível salvar a rotação no Vault. Não inicie cobranças até corrigir a conexão."}},503);
    return json({connected:true,environment,expiresIn:Number(token.expires_in||0)});
  }catch{
    return json({error:{message:"Não foi possível renovar a conexão Mercado Pago."}},503);
  }
});
