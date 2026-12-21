'use client'

// ANAF's register of VAT payers, read through the data server's cache
// (paianjenul-api/anaf_status.py). Free on every card: it is a public
// register, and an inactive firm is the first thing a buyer must see.
const day = (d) => (d ? d.split('-').reverse().join('.') : null)

function Row({ label, value, tone }) {
  return (
    <div className="inv-fisc-row">
      <span>{label}</span>
      <b className={tone || ''}>{value}</b>
    </div>
  )
}

export default function FiscalBox({ fiscal }) {
  if (!fiscal) {
    return (
      <section className="lp-glass inv-card inv-box" aria-label="Stare fiscală ANAF">
        <h3>Stare fiscală (ANAF)</h3>
        <p>Starea fiscală nu a putut fi verificată acum la ANAF.</p>
      </section>
    )
  }
  if (!fiscal.found) {
    return (
      <section className="lp-glass inv-card inv-box" aria-label="Stare fiscală ANAF">
        <h3>Stare fiscală (ANAF)</h3>
        <p>ANAF nu are acest cod fiscal în registrul plătitorilor.</p>
        <div className="inv-hint">Sursa: ANAF · verificat {day(fiscal.checkedAt)}</div>
      </section>
    )
  }
  const vat = fiscal.vatRegistered
    ? `Da, din ${day(fiscal.vatSince) || '-'}`
    : fiscal.vatUntil ? `Nu, anulat la ${day(fiscal.vatUntil)}` : 'Nu'
  const inactive = fiscal.inactive
    ? `Da, din ${day(fiscal.inactiveSince) || '-'}`
    : fiscal.reactivatedOn ? `Nu, reactivată la ${day(fiscal.reactivatedOn)}` : 'Nu'
  return (
    <section className="lp-glass inv-card inv-box" aria-label="Stare fiscală ANAF">
      {fiscal.inactive && <span className="inv-stamp bad">Inactivă</span>}
      <h3 style={{ paddingRight: fiscal.inactive ? 100 : 0 }}>Stare fiscală (ANAF)</h3>
      {fiscal.inactive && <p>ANAF a declarat firma inactivă fiscal. Cine cumpără de la ea nu poate deduce, de regulă, TVA-ul și cheltuiala de pe facturile ei (Codul fiscal, art. 11).</p>}
      <div className="inv-fisc">
        <Row label="Inactivă fiscal" value={inactive} tone={fiscal.inactive ? 'bad' : 'ok'} />
        <Row label="Plătitor de TVA" value={vat} />
        {fiscal.vatRegistered && <Row label="TVA la încasare" value={fiscal.vatOnCollection ? `Da, din ${day(fiscal.vatOnCollectionSince) || '-'}` : 'Nu'} />}
        {fiscal.splitVat && <Row label="TVA defalcată" value="Da" />}
        <Row label="Registrul RO e-Factura" value={fiscal.eFactura ? `Înscrisă din ${day(fiscal.eFacturaSince) || '-'}` : 'Neînscrisă'} />
      </div>
      <div className="inv-hint">Sursa: ANAF, registrul plătitorilor de TVA · verificat {day(fiscal.checkedAt)}</div>
    </section>
  )
}
