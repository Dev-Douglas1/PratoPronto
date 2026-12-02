export default function BrandMark({ compact = false }) {
  return (
    <div className={`brand-mark ${compact ? 'brand-mark--compact' : ''}`} aria-label="PratoPronto">
      <img
        className="brand-logo-image"
        src="/images/pratopronto-logo.svg"
        alt=""
        width="512"
        height="512"
        fetchPriority="high"
      />
      <span className="brand-wordmark" aria-hidden="true">
        Prato<strong>Pronto</strong>
      </span>
    </div>
  )
}
