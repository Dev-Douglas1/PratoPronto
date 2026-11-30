# Mercado Pago Marketplace — OAuth (sandbox)

Esta branch prepara a integração Mercado Pago Marketplace para pagamentos de pedidos em modo Sandbox. O Asaas permanece como provedor padrão e continua responsável pela mensalidade SaaS de R$ 49,90.

## Segredos necessários no Supabase

Configurar em Supabase Dashboard → Edge Functions → Secrets:

- `MERCADOPAGO_ENVIRONMENT=sandbox`
- `MERCADOPAGO_CLIENT_ID`: Client ID / App ID da aplicação Mercado Pago Developers.
- `MERCADOPAGO_CLIENT_SECRET`: Client Secret da aplicação.
- `MERCADOPAGO_REDIRECT_URI=https://hllvhzzbkjmhxymuwqis.supabase.co/functions/v1/mercadopago-oauth-callback`
- `MERCADOPAGO_WEBHOOK_SECRET`: chave de assinatura de Webhooks da aplicação.
- `APP_PUBLIC_URL`: URL pública do frontend de homologação.
- `MERCADOPAGO_WEBHOOK_URL` (opcional): URL pública do webhook; por padrão usa a URL da Edge Function no Supabase.

Para testar somente o preview, usar `VITE_ORDER_PAYMENT_PROVIDER=mercadopago` e `VITE_MERCADOPAGO_ENVIRONMENT=sandbox`. Não configurar essas variáveis na produção antes da homologação.

Nunca colocar Client Secret, Access Tokens ou Refresh Tokens em variáveis públicas do frontend ou no repositório.

## Aplicação Mercado Pago Developers

Criar/configurar a aplicação como **Pagamentos online → Checkout Pro → Marketplace**, não como integração de vendedor comum.

1. Manter a aplicação em modo Test durante a homologação.
2. Cadastrar exatamente a Redirect URI informada acima.
3. Habilitar Authorization Code com PKCE (S256).
4. Garantir que a Redirect URI no Mercado Pago e no Supabase seja idêntica.
5. Confirmar com o Mercado Pago a elegibilidade da conta da plataforma e dos vendedores para Split 1:1. A documentação do produto exige requisitos de cadastro/KYC do vendedor e OAuth individual.

O Checkout Pro usa o token OAuth do restaurante e o parâmetro `marketplace_fee`. A comissão do PratoPronto é calculada em 5% sobre o subtotal dos itens, sem incluir a taxa de entrega. Tarifas de processamento do Mercado Pago continuam sendo custos do meio de pagamento, não custos de infraestrutura.

## Edge Functions

- `mercadopago-oauth-start`: inicia OAuth autenticado com state de uso único e PKCE.
- `mercadopago-oauth-callback`: recebe o redirecionamento público, consome o state, troca o código e armazena credenciais no Vault.
- `mercadopago-oauth-refresh`: renova tokens.
- `mercadopago-connection-status`: consulta o estado da conexão.
- `mercadopago-order-payment`: cria preferência Checkout Pro.
- `mercadopago-webhook`: valida HMAC e reconcilia pagamentos, estornos e chargebacks.
- `mercadopago-refund`: processa cancelamento/estorno integral com idempotência.

O callback OAuth e o webhook são endpoints públicos por exigência do fluxo externo; ambos devem validar, respectivamente, state de uso único e assinatura HMAC. As demais funções mantêm validação JWT.

## Migrations e validação

A branch contém seis migrations:

1. `20261130120000_mercadopago_marketplace_oauth.sql`
2. `20261130130000_mercadopago_checkout_webhooks.sql`
3. `20261130140000_provider_aware_order_checkout.sql`
4. `20261130150000_provider_aware_order_quote.sql`
5. `20261130160000_mercadopago_refunds_chargebacks.sql`
6. `20261130170000_mercadopago_chargeback_lifecycle.sql`

A suíte de migrations aplica as seis em PostgreSQL isolado (PGlite), usando fixtures das tabelas e constraints financeiras. O workflow de validação da PR também executa testes do frontend, verificação de segredos, build e checagem de tipos das Edge Functions.

**As migrations ainda não foram aplicadas ao projeto Supabase conectado.** O projeto conectado contém dados e funções do Asaas e não deve ser alterado para homologar o Mercado Pago. Não aplicar migrations nem publicar funções nele enquanto não houver um projeto/ambiente Sandbox separado.

## Webhooks

Cadastrar na aplicação Marketplace:

`https://hllvhzzbkjmhxymuwqis.supabase.co/functions/v1/mercadopago-webhook`

Habilitar os eventos `payment` e `topic_chargebacks_wh`. O evento de chargeback é consultado em `/v1/chargebacks/{id}` com o token OAuth do vendedor e o `X-Caller-Id`; o campo `coverage_applied` informa o resultado de cobertura. A chave secreta de Webhooks deve pertencer à mesma aplicação.

## Implementado no código, ainda sem homologação externa

- OAuth por restaurante, state de uso único, PKCE S256, Vault e renovação de token.
- Checkout Pro com `marketplace_fee`.
- Webhook HMAC e conciliação idempotente de pagamentos.
- Preparação/finalização de estornos integrais.
- Registro e ciclo de chargeback (aberto, ganho ou perdido).
- Bloqueio de troca de provedor/ambiente com pedido pendente.
- Asaas preservado como padrão e para assinaturas SaaS.

O código de estorno e chargeback está implementado, mas ainda não foi validado com respostas reais da API do Mercado Pago em Sandbox. Não considerar a integração financeira homologada até executar os fluxos ponta a ponta com contas de teste autorizadas.

## Pendências externas antes de habilitar pagamentos

- Obter Client ID, Client Secret e Webhook secret da aplicação de teste.
- Configurar os segredos no projeto Supabase de homologação.
- Conectar uma conta vendedora Sandbox por OAuth e executar testes de Pix, cartão, webhook, estorno e chargeback.
- Confirmar a habilitação de Marketplace/Split 1:1 com o Mercado Pago.
- Conciliar os valores efetivos de tarifa, comissão, repasse e reversão.

Nenhuma cobrança real deve ser feita durante esta etapa.