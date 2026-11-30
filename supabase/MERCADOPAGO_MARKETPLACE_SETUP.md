# Mercado Pago Marketplace — OAuth (sandbox)

This branch introduces the first isolated step of the Mercado Pago marketplace migration.
It does not replace or disable Asaas, and it does not enable order checkout yet.

## Required Supabase Edge Function secrets

Set these values in Supabase Dashboard → Edge Functions → Secrets:

- `MERCADOPAGO_ENVIRONMENT=sandbox`
- `MERCADOPAGO_CLIENT_ID`: application Client ID / App ID from Mercado Pago Developers
- `MERCADOPAGO_CLIENT_SECRET`: application Client Secret
- `MERCADOPAGO_REDIRECT_URI=https://hllvhzzbkjmhxymuwqis.supabase.co/functions/v1/mercadopago-oauth-callback`

Never put Client Secret, seller Access Tokens, or Refresh Tokens in frontend environment variables or source control.

## Mercado Pago Developers application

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

Migration `20261130120000_mercadopago_marketplace_oauth.sql` adds Mercado Pago to the existing provider constraints, creates a private one-time OAuth state table, and extends the Vault RPC. It is additive and preserves Asaas records.

Apply this migration only after reviewing it against the target project's current migration state. Do not deploy the functions before the migration and secrets are in place.

## Not implemented in this phase

- Checkout Pro preference creation and `marketplace_fee`
- Mercado Pago payment webhook signature validation and reconciliation
- Seller token refresh/revocation lifecycle
- Refunds and financial ledger reconciliation
- UI to connect/disconnect Mercado Pago from the restaurant dashboard

No real payment should be attempted until those pieces are implemented and sandbox tests pass.
