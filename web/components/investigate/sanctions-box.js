'use client'

import { Loader2, RefreshCw } from 'lucide-react'

// EU, UN and US (OFAC) sanctions lookup on a name, against our own index.
// An outage reads as "could not check", never as a clean result.
export default function SanctionsBox({ name, result, onCheck }) {
  const clean = result?.checked && !result.error && !result.found
  return (
    <section className="lp-glass inv-card inv-box" aria-label="Verificare sancțiuni">
      {clean && <span className="inv-stamp ok">Curat</span>}
      {result?.found && <span className="inv-stamp warn">De verificat</span>}
      <h3 style={{ paddingRight: 90 }}>Verificare sancțiuni</h3>
      {!result && <p className="flex items-center gap-2"><Loader2 size={13} className="animate-spin" /> Verificăm listele UE, ONU și OFAC...</p>}
      {clean && <p>Numele „{name}” nu apare pe listele de sancțiuni UE, ONU și SUA (OFAC).</p>}
      {result?.error && (
        <>
          <p>Verificarea nu a putut fi făcută acum.</p>
          <button type="button" className="lp-btn-outline inv-btn sm self-start" onClick={onCheck}><RefreshCw size={13} /> Încearcă din nou</button>
        </>
      )}
      {result?.found && (
        <>
          <p>{result.count} {result.count === 1 ? 'potrivire după nume, neverificată' : 'potriviri după nume, neverificate'}. Un nume identic nu înseamnă aceeași persoană: confirmă pe lista oficială înainte de orice concluzie.</p>
          <div className="flex flex-col gap-1.5">
            {result.results.map((r, i) => (
              <div key={i} className="rounded-md p-2 text-[12px]" style={{ border: '1px solid var(--lp-line-2)' }}>
                <b style={{ color: 'var(--lp-heading)' }}>{r.name}</b> <span className="inv-hint">{r.schema}</span>
                {r.topics.length > 0 && <div className="inv-tags mt-1">{r.topics.slice(0, 3).map((t, ti) => <span key={ti}>{t}</span>)}</div>}
              </div>
            ))}
          </div>
        </>
      )}
      <div className="inv-tags"><span>UE</span><span>ONU</span><span>OFAC</span></div>
    </section>
  )
}
