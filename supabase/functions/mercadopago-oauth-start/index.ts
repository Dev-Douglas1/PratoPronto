import { createClient } from "npm:@supabase/supabase-js@2.57.4";

const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const admin = createClient(supabaseUrl, serviceRoleKey, { auth: { persistSession: false, autoRefreshToken: false } });
const headers = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info", "Access-Control-Allow-Methods": "POST, OPTIONS", "Content-Type": "application/json", "Cache-Control": "no-store" };
const json = (body: unknown, status=200) => new Response(JSON.stringify(body), { status, headers });
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g,"-").replace(/\//g,"_").replace(/=+$/,"");
async function sha256(value: string) {
  return b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))));
}

Deno.serve(async (request) => {
  if (request.method === "OPTIONS") return new Response(null,{headers});
  if (request.method !== "POST") return json({error:{message:"Use POST."}},405);
  try {
    const bearer = request.headers.get("Authorization")?.match(/^Bearer\s+(.+)$/i)?.[1];
    if (!bearer) return json({error:{message:"Entre na sua conta."}},401);
    const {data: auth,error: authError} = await admin.auth.getUser(bearer);
    const user = auth?.user;
    if (authError || !user?.id || !user.email_confirmed_at) return json({error:{message:"Sessão inválida ou e-mail não confirmado."}},401);
    const raw = await request.text();
    if (raw.length > 4000) return json({error:{message:"Solicitação muito grande."}},413);
    let body:any; try { body=JSON.parse(raw); } catch { return json({error:{message:"JSON inválido."}},400); }
    const restaurantId=body?.restaurantId;
    if (typeof restaurantId!=="string" || !uuid.test(restaurantId)) return json({error:{message:"Empresa inválida."}},400);
    const environment=Deno.env.get("MERCADOPAGO_ENVIRONMENT") || "";
    const clientId=Deno.env.get("MERCADOPAGO_CLIENT_ID") || "";
    const redirectUri=Deno.env.get("MERCADOPAGO_REDIRECT_URI") || "";
    if (!["sandbox","production"].includes(environment) || !clientId || !redirectUri) {
      return json({error:{message:"Configure MERCADOPAGO_ENVIRONMENT, MERCADOPAGO_CLIENT_ID e MERCADOPAGO_REDIRECT_URI nos Secrets."}},503);
    }
    const {data: membership} = await admin.from("restaurant_members").select("role,active")
      .eq("restaurante_id",restaurantId).eq("profile_id",user.id).eq("active",true).maybeSingle();
    if (!membership || membership.role!=="owner") return json({error:{message:"Somente o proprietário pode conectar a conta Mercado Pago."}},403);
    const {data: restaurant} = await admin.from("restaurantes").select("ativo,account_status").eq("id",restaurantId).maybeSingle();
    if (!restaurant || restaurant.ativo!==true || restaurant.account_status!=="active") return json({error:{message:"Empresa suspensa ou não aprovada não pode habilitar recebimentos."}},403);
    const state=b64url(crypto.getRandomValues(new Uint8Array(32)));
    const verifier=b64url(crypto.getRandomValues(new Uint8Array(48)));
    const challenge=await sha256(verifier);
    const {error: stateError}=await admin.rpc("edge_create_mercadopago_oauth_state",{
      p_state_hash:await sha256(state),p_restaurant_id:restaurantId,p_user_id:user.id,
      p_environment:environment,p_code_verifier:verifier
    });
    if (stateError) return json({error:{message:"Não foi possível iniciar a autorização segura."}},503);
    const url=new URL("https://auth.mercadopago.com.br/authorization");
    url.searchParams.set("client_id",clientId);
    url.searchParams.set("response_type","code");
    url.searchParams.set("platform_id","mp");
    url.searchParams.set("redirect_uri",redirectUri);
    url.searchParams.set("state",state);
    url.searchParams.set("code_challenge",challenge);
    url.searchParams.set("code_challenge_method","S256");
    url.searchParams.set("scope","offline_access");
    return json({authorizationUrl:url.toString(),expiresInSeconds:600});
  } catch {
    return json({error:{message:"Não foi possível iniciar a conexão Mercado Pago."}},503);
  }
});
