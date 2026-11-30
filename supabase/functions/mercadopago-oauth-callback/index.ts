import { createClient } from "npm:@supabase/supabase-js@2.57.4";

const supabaseUrl=Deno.env.get("SUPABASE_URL")!;
const serviceRoleKey=Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const admin=createClient(supabaseUrl,serviceRoleKey,{auth:{persistSession:false,autoRefreshToken:false}});
const headers={"Content-Type":"text/html; charset=utf-8","Cache-Control":"no-store","X-Content-Type-Options":"nosniff","Content-Security-Policy":"default-src 'none'; style-src 'unsafe-inline'"};
const page=(message:string,status=200)=>new Response(`<!doctype html><html lang="pt-BR"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>PratoPronto · Mercado Pago</title><body style="font:16px system-ui;max-width:560px;margin:12vh auto;padding:24px;color:#222"><h1>Conexão Mercado Pago</h1><p>${message}</p><p>Você pode fechar esta janela e voltar ao PratoPronto.</p></body></html>`,{status,headers});
const sha256=async(value:string)=>Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(value)))).map(b=>b.toString(16).padStart(2,"0")).join("");

Deno.serve(async(request)=>{
  if(request.method!=="GET") return page("Método não permitido.",405);
  try{
    const url=new URL(request.url);
    const code=url.searchParams.get("code")||"";
    const state=url.searchParams.get("state")||"";
    const providerError=url.searchParams.get("error");
    if(providerError) return page("A autorização foi cancelada ou recusada. Nenhuma conta foi conectada.",400);
    if(!code || code.length>2048 || !state || state.length>256) return page("Retorno OAuth incompleto ou inválido.",400);
    const {data: rows,error: consumeError}=await admin.rpc("edge_consume_mercadopago_oauth_state",{p_state_hash:await sha256(state)});
    const saved=Array.isArray(rows)?rows[0]:null;
    if(consumeError || !saved) return page("Esta autorização expirou ou já foi utilizada. Inicie a conexão novamente pelo painel da empresa.",400);
    const environment=saved.environment;
    const clientId=Deno.env.get("MERCADOPAGO_CLIENT_ID")||"";
    const clientSecret=Deno.env.get("MERCADOPAGO_CLIENT_SECRET")||"";
    const redirectUri=Deno.env.get("MERCADOPAGO_REDIRECT_URI")||"";
    if(!clientId || !clientSecret || !redirectUri) return page("A configuração segura da aplicação está incompleta. Nenhum token foi armazenado.",503);
    const tokenResponse=await fetch("https://api.mercadopago.com/oauth/token",{
      method:"POST",headers:{"Content-Type":"application/json","Accept":"application/json"},
      signal:AbortSignal.timeout(20000),
      body:JSON.stringify({client_id:clientId,client_secret:clientSecret,grant_type:"authorization_code",code,redirect_uri:redirectUri,code_verifier:saved.code_verifier,test_token:environment==="sandbox"?"true":"false"})
    });
    const tokenData:any=await tokenResponse.json().catch(()=>({}));
    if(!tokenResponse.ok || typeof tokenData.access_token!=="string" || typeof tokenData.refresh_token!=="string" || !tokenData.user_id){
      return page("O Mercado Pago não concluiu a troca do código OAuth. Revise Client ID, Client Secret, Redirect URI e ambiente; depois tente conectar novamente.",502);
    }
    if(!String(tokenData.scope||"").split(/\\s+/).includes("offline_access")){
      return page("A aplicação não recebeu a permissão offline_access. Habilite essa permissão no painel Mercado Pago e refaça a conexão; o token atual não foi armazenado.",403);
    }
    const {data: membership}=await admin.from("restaurant_members").select("role,active")
      .eq("restaurante_id",saved.restaurant_id).eq("profile_id",saved.user_id).eq("active",true).maybeSingle();
    const {data: restaurant}=await admin.from("restaurantes").select("ativo,account_status").eq("id",saved.restaurant_id).maybeSingle();
    if(!membership || membership.role!=="owner" || !restaurant || restaurant.ativo!==true || restaurant.account_status!=="active"){
      return page("A permissão do proprietário ou a situação da empresa mudou durante a autorização. A conta não foi conectada.",403);
    }
    const credentials=JSON.stringify({
      access_token:tokenData.access_token,refresh_token:tokenData.refresh_token,
      public_key:tokenData.public_key||null,user_id:String(tokenData.user_id),
      expires_in:Number(tokenData.expires_in||0),obtained_at:new Date().toISOString()
    });
    const {error: storeError}=await admin.rpc("edge_store_gateway_secret",{
      p_restaurant_id:saved.restaurant_id,p_provider:"mercadopago",p_environment:environment,
      p_provider_account_id:String(tokenData.user_id),p_wallet_id:String(tokenData.user_id),
      p_api_key:credentials,p_onboarding_status:"active",
      p_metadata:{connectedAt:new Date().toISOString(),tokenType:tokenData.token_type||"Bearer",scope:tokenData.scope||null}
    });
    if(storeError) return page("A conta foi autorizada, mas não foi possível guardar as credenciais no Vault. Não tente realizar pagamentos; solicite nova conexão após corrigir a configuração.",503);
    return page("Conta Mercado Pago conectada e credenciais armazenadas no Vault do Supabase. O checkout ainda não foi habilitado; os pagamentos permanecem desativados até concluirmos a integração e os testes.",200);
  }catch{
    return page("Falha ao concluir a conexão. Nenhuma confirmação de pagamento foi realizada.",503);
  }
});
