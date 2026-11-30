# Mercado Pago Marketplace — OAuth (sandbox)

This branch prepares a sandbox-first Mercado Pago Marketplace integration for order payments. Asaas remains the default provider and continues to handle the SaaS subscription of R$ 49.90.

## Required Supabase Edge Function secrets

Set these values in Supabase Dashboard → Edge Functions → Secrets:

- `MERCADOPAGO_ENVIRONMENT=sandbox`
- `MERCADOPAGO_CLIENT_ID`: application Client ID / App ID from Mercado Pago Developers
- `MERCADOPAGO_CLIENT_SECRET`: application Client Secret
- `MERCADOPAGO_REDIRECT_URI=https://hllvhzzbkjmhxymuwqis.supabase.co/functions/v1/mercadopago-oauth-callback`
- `MERCADOPAGO_WEBHOOK_SECRET`: signing secret configured in Mercado Pago Developers.
- `APP_PUBLIC_URL=https://prato-pronto-tau.vercel.app`
- `MERCADOPAGO_WEBHOOK_URL` (optional): public webhook function URL; defaults to the Supabase function URL.

For preview-only frontend testing, use `VITE_ORDER_PAYMENT_PROVIDER=mercadopago` and `VITE_MERCADOPAGO_ENVIRONMENT=sandbox`. Keep these variables out of production until sandbox homologation is complete.

Never put Client Secret, seller Access Tokens, or Refresh Tokens in frontend environment variables or source control.

## Mercado Pago Developers application

Crie/edite a aplicação como **Pagamentos online → Checkout Pro → Marketplace** (não como uma integração de vendedor comum). A documentação oficial do Split 1:1 exige conta de vendedor com KYC nível 6 e OAuth de cada vendedor. O checkout deve usar o access token OAuth de cada restaurante e o parâmetro `marketplace_fee`; o Mercado Pago desconta primeiro a tarifa de processamento e depois a comissão do marketplace. A solução 1:1 permite apenas saldo disponível entre contas Mercado Pago.

1. Keep the application in Test while validating.
2. Register the exact Redirect URI above in application settings.
3. Enable Authorization Code with PKCE (S256).
4. Keep the requested redirect URL exactly identical in Mercado Pago and Supabase secrets.
5. The seller account must meet Mercado Pago Marketplace Split 1:1 prerequisites; the platform account also needs marketplace eligibility.

## Functions

- `mercadopago-oauth-start`: authenticated owner starts a one-time OAuth authorization.
- `mercadopago-oauth-callback`: public OAuth redirect endpoint; validates and consumes one-time state, exchanges the code with PKCE, rechecks owner/company status, and stores token JSON in Supabase Vault via the financial RPC.

The callback is intentionally configured with `verify_jwt = false` because Mercado Pago redirects the seller's browser without a Supabase JWT. Its application-level one-time state is mandatory. The start endpoint keeps the default JWT verification enabled.

## Database

Migrations `20261130120000_mercadopago_marketplace_oauth.sql` and `20261130130000_mercadopago_checkout_webhooks.sql` add Mercado Pago provider support, OAuth state storage, Vault token storage, Checkout Pro preference records and webhook reconciliation RPCs. Migration `20261130140000_provider_aware_order_checkout.sql` routes checkout and storefront availability using the selected provider/environment, while retaining Asaas defaults for legacy callers. These migrations have not yet been applied to the linked project.

Apply this migration only after reviewing it against the target project's current migration state. Do not deploy the functions before the migration and secrets are in place.

## Included in this branch

- OAuth connection panel in restaurant settings.
- Checkout Pro preference creation with `marketplace_fee`.
- HMAC webhook validation and payment reconciliation.
- Seller token refresh and storage in Supabase Vault.
- Provider-aware checkout and storefront migration.

## Configuração de Webhooks no Mercado Pago

Configure o endpoint `https://hllvhzzbkjmhxymuwqis.supabase.co/functions/v1/mercadopago-webhook` na aplicação Marketplace e habilite os eventos `payment` e `topic_chargebacks_wh`. O evento de chargeback é consultado em `/v1/chargebacks/{id}` usando o token OAuth do vendedor e o `X-Caller-Id`; o `coverage_applied` determina se a contestação foi ganha, perdida ou continua aberta. A assinatura deve ser a chave secreta de Webhooks da mesma aplicação.

## Still required before production

- Homologar estornos e ciclo de chargeback com contas de teste.
- Sandbox end-to-end tests with an authorized seller and buyer account.
- Confirm Marketplace/Split 1:1 eligibility with Mercado Pago.
- Apply migrations and deploy functions only after SQL validation and secret configuration.

No real payment should be attempted until those pieces are implemented and sandbox tests pass.

## Checkout Pro e conciliação (implementação em revisão)

- O Checkout Pro clássico usa `POST /checkout/preferences`, token OAuth do vendedor e `marketplace_fee` para a comissão do marketplace.
- O valor da comissão segue a regra financeira atual do PratoPronto: 5% sobre o subtotal dos itens, sem taxa de entrega.
- A preferência recebe `external_reference` com o UUID do pedido e `notification_url` com um identificador do pedido para localizar a conta vendedora antes de consultar o pagamento.
- O webhook valida `x-signature` com HMAC-SHA256 e consulta o pagamento usando o token OAuth do vendedor. Só marca pedido como pago quando status, conta coletora, referência externa, moeda e valor correspondem ao registro local.
- A conciliação é idempotente por pedido, pagamento e evento. Eventos duplicados não devem criar uma segunda confirmação.

## Limitações que permanecem

- O estorno Mercado Pago ainda não foi integrado ao fluxo de atendimento. Não aprove estornos reais até existir a rotina idempotente e a conciliação do webhook de refund.
- A elegibilidade comercial do marketplace/split 1:1 deve ser confirmada pelo Mercado Pago. Para Split 1:1, a documentação oficial exige conta de vendedor com KYC nível 6, aplicação configurada como Marketplace e OAuth; a comissão de marketplace é aplicada após a taxa do Mercado Pago. Em reembolsos, o valor é debitado proporcionalmente do vendedor e do marketplace, e o vendedor precisa ter saldo suficiente para a parte dele.
- A integração não foi implantada nem testada contra credenciais de Sandbox. A branch e a PR contêm apenas código para revisão.
- A mensalidade SaaS de R$ 49,90 permanece no Asaas.
