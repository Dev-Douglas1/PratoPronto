import { createClient } from "npm:@supabase/supabase-js@2.57.4";
const url=Deno.env.get("SUPABASE_URL")!,key=Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const admin=createClient(url,key,{auth:{persistSession:false,autoRefreshToken:false}});
const headers={"Access-Control-Allow-Origin":"*","Access-Control-Allow-Headers":"authorization, apikey, content-type, x-client-info","Access-Control-Allow-Methods":"POST, OPTIONS","Content-Type":"application/json","Cache-Control":"no-store"};
const json=(body:unknown,status=200)=>new Response(JSON.stringify(body),{status,headers});
Deno.serve(async(req)=>{
  if(req.method==="OPTIONS")return new Response(null,{headers});
  if(req.method!=="POST")return json({error:{message:"Use POST."}},405);
  try{
    const token=req.headers.get("Authorization")?.match(/^Bearer\s+(.+)$/i)?.[1];
    if(!token)return json({error:{message:"Entre na sua conta."}},401);
    const {data:auth,error}=await admin.auth.getUser(token),user=auth?.user;
    if(error||!user?.id||!user.email_confirmed_at)return json({error:{message:"Sessão inválida."}},401);
    const body=await req.json().catch(()=>({})),restaurantId=body?.restaurantId;
    if(typeof restaurantId!=="string")return json({error:{message:"Empresa inválida."}},400);
    const {data:member}=await admin.from("restaurant_members").select("role,active").eq("restaurante_id",restaurantId).eq("profile_id",user.id).eq("active",true).maybeSingle();
    if(!member||member.role!=="owner")return json({error:{message:"Somente o proprietário pode consultar a conexão."}},403);
    const environment=Deno.env.get("MERCADOPAGO_ENVIRONMENT")||"sandbox";
    const {data:rows,error:secretError}=await admin.rpc("edge_get_gateway_secret",{p_restaurant_id:restaurantId,p_provider:"mercadopago",p_environment:environment});
    if(secretError)return json({error:{message:"Não foi possível consultar a conexão."}},503);
    const account=Array.isArray(rows)?rows[0]:rows;
    if(!account?.api_key)return json({connected:false,environment});
    let credentials:any;try{credentials=JSON.parse(account.api_key);}catch{return json({connected:false,environment,needsReconnect:true});}
    return json({connected:account.onboarding_status==="active",environment,accountId:account.provider_account_id,
      expiresAt:credentials.obtained_at&&credentials.expires_in?new Date(Date.parse(credentials.obtained_at)+Number(credentials.expires_in)*1000).toISOString():null});
  }catch{return json({error:{message:"Não foi possível consultar a conexão Mercado Pago."}},503);}
});
