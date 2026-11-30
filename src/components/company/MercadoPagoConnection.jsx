import { useCallback, useEffect, useState } from 'react'
import { getSupabase } from '../../lib/supabase.js'
import { restaurantIdForSlug } from '../../services/company.js'

export default function MercadoPagoConnection({ companyId }) {
  const [restaurantId, setRestaurantId] = useState('')
  const [status, setStatus] = useState(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const refresh = useCallback(async (id = restaurantId) => {
    if (!id) return
    setBusy(true); setError('')
    try {
      const { data, error: invokeError } = await getSupabase().functions.invoke('mercadopago-connection-status', { body: { restaurantId: id } })
      if (invokeError || data?.error?.message) throw new Error(data?.error?.message || invokeError.message)
      setStatus(data)
    } catch (err) { setError(err.message || 'Não foi possível consultar a conexão.') }
    finally { setBusy(false) }
  }, [restaurantId])

  useEffect(() => {
    let active = true
    restaurantIdForSlug(companyId).then(id => {
      if (!active) return
      setRestaurantId(id)
      refresh(id)
    }).catch(err => { if (active) setError(err.message || 'Não foi possível identificar a empresa.') })
    return () => { active = false }
  }, [companyId])

  useEffect(() => {
    const onFocus = () => refresh()
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [refresh])

  async function connect() {
    setBusy(true); setError('')
    try {
      const { data, error: invokeError } = await getSupabase().functions.invoke('mercadopago-oauth-start', { body: { restaurantId } })
      if (invokeError || data?.error?.message) throw new Error(data?.error?.message || invokeError.message)
      if (!data?.authorizationUrl || !data.authorizationUrl.startsWith('https://auth.mercadopago.com/')) throw new Error('URL de autorização inválida.')
      window.location.assign(data.authorizationUrl)
    } catch (err) { setError(err.message || 'Não foi possível iniciar a conexão.'); setBusy(false) }
  }

  return <section className="company-panel">
    <h2>Conta Mercado Pago</h2>
    <p>Conecte a conta do restaurante para preparar recebimentos online. A autorização é feita diretamente no Mercado Pago; os tokens ficam protegidos no Vault do Supabase.</p>
    <p role="status"><b>{status?.connected ? 'Conta conectada' : status?.needsReconnect ? 'Reconexão necessária' : 'Conta não conectada'}</b>{status?.environment ? ' · Ambiente ' + (status.environment === 'sandbox' ? 'Sandbox' : 'Produção') : ''}</p>
    {status?.accountId && <small>Identificador da conta: {status.accountId}</small>}
    {error && <p className="company-alert" role="alert">{error}</p>}
    <div className="inline-actions">
      <button type="button" className="company-button primary" disabled={busy || !restaurantId} onClick={connect}>{busy ? 'Aguarde…' : status?.connected ? 'Reconectar conta' : 'Conectar Mercado Pago'}</button>
      <button type="button" className="company-button secondary" disabled={busy || !restaurantId} onClick={() => refresh()}>{busy ? 'Consultando…' : 'Atualizar status'}</button>
    </div>
    <small>Conectar a conta não ativa pagamentos reais por si só. O checkout permanece controlado pela configuração do ambiente.</small>
  </section>
}
