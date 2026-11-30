import { useMemo, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import AppScreen from '../components/AppScreen.jsx'
import TopBar from '../components/TopBar.jsx'
import CatalogResults from '../components/CatalogResults.jsx'
import BottomActions from '../components/BottomActions.jsx'
import BottomNav from '../components/BottomNav.jsx'
import useCatalog from '../hooks/useCatalog.js'
import { isMainDish, matchesProductSearch } from '../shared/catalog-category.js'
import { normalizeSearch, DEFAULT_COMPANY_ID } from '../config/marketplace.js'

function money(value) {
  return Number(value || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })
}

function storePath(companyId) {
  return companyId === DEFAULT_COMPANY_ID ? '/pratos' : '/loja/' + encodeURIComponent(companyId)
}

function productPath(product) {
  return '/produto/' + encodeURIComponent(product.companyId) + '/' + encodeURIComponent(product.id)
}

export default function Pizzas() {
  const navigate = useNavigate()
  const [busca, setBusca] = useState('')
  const [somenteOfertas, setSomenteOfertas] = useState(false)
  const { catalog, companies = [], companyCount, loading, error, confirmed, retry } = useCatalog()
  const termoAtivo = busca.trim().length >= 2

  const filtradas = useMemo(
    () => catalog.filter(produto =>
      isMainDish(produto)
      && matchesProductSearch(produto, busca)
      && (!somenteOfertas || (confirmed && produto.ofertaAtiva)),
    ),
    [busca, catalog, somenteOfertas, confirmed],
  )

  const empresasRelacionadas = useMemo(() => {
    if (!termoAtivo) return []
    const needle = normalizeSearch(busca)
    const productCompanyIds = new Set(filtradas.map(product => product.companyId))
    return companies
      .filter(company => productCompanyIds.has(company.slug) || normalizeSearch(company.nome).includes(needle))
      .slice(0, 4)
  }, [busca, companies, filtradas, termoAtivo])

  const sugestoesDePratos = filtradas.slice(0, 5)

  return (
    <AppScreen className="screen-with-nav menu-screen">
      <TopBar titulo="PratoPronto" voltar={false} carrinho perfil />
      <main className="catalog-surface" aria-labelledby="catalog-title">
        <div className="catalog-heading">
          <small>Cardápios das lojas parceiras</small>
          <h1 id="catalog-title">O que vai pedir hoje?</h1>
          <p>Explore pratos dos estabelecimentos parceiros cadastrados no PratoPronto.</p>
        </div>
        <label className="search-box">
          <span aria-hidden="true">⌕</span>
          <input type="search" value={busca} onChange={event => setBusca(event.target.value)}
            placeholder="Buscar prato ou estabelecimento..." aria-label="Buscar pratos e estabelecimentos"
            autoComplete="off" enterKeyHint="search" />
          {busca && <button className="catalog-search-clear" type="button" onClick={() => setBusca('')} aria-label="Limpar pesquisa">×</button>}
        </label>

        {termoAtivo && (
          <section className="catalog-search-suggestions" aria-label="Sugestões da pesquisa">
            {loading ? (
              <p className="catalog-search-status" role="status">Buscando pratos e lojas…</p>
            ) : (
              <>
                {sugestoesDePratos.length > 0 && (
                  <div className="catalog-suggestion-group">
                    <div className="catalog-suggestion-heading"><h2>Pratos encontrados</h2><span>{filtradas.length}</span></div>
                    {sugestoesDePratos.map(product => (
                      <Link className="catalog-suggestion-product" key={product.companyId + ':' + product.id} to={productPath(product)}>
                        <img src={product.imagem || '/icons/app-icon.svg'} alt="" loading="lazy"
                          onError={event => { event.currentTarget.onerror = null; event.currentTarget.src = '/icons/app-icon.svg' }} />
                        <span className="catalog-suggestion-copy">
                          <strong>{product.nome}</strong>
                          <small>{product.companyName || 'Loja parceira'} · {product.categoria || 'Prato'}</small>
                          <b>{money(product.preco)}</b>
                        </span>
                        <span className="catalog-suggestion-arrow" aria-hidden="true">›</span>
                      </Link>
                    ))}
                  </div>
                )}

                {empresasRelacionadas.length > 0 && (
                  <div className="catalog-suggestion-group">
                    <div className="catalog-suggestion-heading"><h2>Lojas relacionadas</h2><span>{empresasRelacionadas.length}</span></div>
                    {empresasRelacionadas.map(company => {
                      const relatedCount = filtradas.filter(product => product.companyId === company.slug).length
                      return (
                        <Link className="catalog-suggestion-company" key={company.id} to={storePath(company.slug)}>
                          <span className="catalog-suggestion-logo">
                            {company.avatar_url && <img src={company.avatar_url} alt="" loading="lazy" onError={event => { event.currentTarget.hidden = true }} />}
                            <span>{String(company.nome || 'Loja').trim().slice(0, 1).toUpperCase()}</span>
                          </span>
                          <span className="catalog-suggestion-copy">
                            <strong>{company.nome}</strong>
                            <small>{relatedCount > 0 ? relatedCount + (relatedCount === 1 ? ' prato relacionado' : ' pratos relacionados') : 'Estabelecimento correspondente'}</small>
                            <b>Ver cardápio da loja</b>
                          </span>
                          <span className="catalog-suggestion-arrow" aria-hidden="true">›</span>
                        </Link>
                      )
                    })}
                  </div>
                )}

                {!sugestoesDePratos.length && !empresasRelacionadas.length && (
                  <p className="catalog-search-status">Nenhum prato ou estabelecimento encontrado para “{busca}”.</p>
                )}
              </>
            )}
          </section>
        )}

        <nav className="category-tabs" aria-label="Categorias do cardápio">
          <button className="is-active" type="button" aria-current="page">🍽️ Pratos</button>
          <button type="button" onClick={() => navigate('/bebidas')}>🥤 Bebidas</button>
          <button type="button" onClick={() => navigate('/sobremesas')}>🍰 Sobremesas</button>
        </nav>
        <button className="offer-filter" type="button" disabled={!confirmed || loading}
          aria-pressed={somenteOfertas} onClick={() => setSomenteOfertas(value => !value)}>
          {somenteOfertas ? '✓ Mostrando ofertas · ver todos' : 'Ver produtos em oferta'}
        </button>
        <div className="section-heading">
          <h2>{termoAtivo ? 'Resultados no cardápio' : 'Pratos disponíveis'}</h2>
          <span>{loading ? 'Carregando…' : filtradas.length + ' opções'}</span>
        </div>
        <p className="catalog-partner-count" aria-live="polite">
          {companyCount > 0 ? companyCount + (companyCount === 1 ? ' loja parceira' : ' lojas parceiras') : ''}
        </p>
        <CatalogResults produtos={filtradas} loading={loading} error={error} retry={retry} confirmed={confirmed} />
        <BottomActions>
          <button className="btn btn-secondary" type="button" onClick={() => navigate('/bebidas')}>Ver bebidas</button>
          <button className="btn btn-primary" type="button" onClick={() => navigate('/carrinho')}>Ver pedido</button>
        </BottomActions>
      </main>
      <BottomNav />
    </AppScreen>
  )
}
