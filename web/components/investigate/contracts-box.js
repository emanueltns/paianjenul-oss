'use client'

import { useEffect, useState } from 'react'
import { Loader2 } from 'lucide-react'
import { anafFetch } from '@/lib/investigate-client'
import { pastLimit, sleepWait } from '@/lib/past-limit'

// Contracts the firm won in public procurement (SEAP), from the data
// server's procurement.db (paianjenul-api/procurement.py). A consortium
// member's row carries the whole contract's value, so the box says which
// contracts were shared instead of splitting a sum the source never split.
const SHOWN = 5
const lei = (v) => {
  if (v == null) return '-'
  const a = Math.abs(v)
  const f = (n) => n.toLocaleString('ro-RO', { maximumFractionDigits: 1 })
  if (a >= 1e9) return `${f(v / 1e9)} mld. lei`
  if (a >= 1e6) return `${f(v / 1e6)} mil. lei`
  if (a >= 1e3) return `${f(v / 1e3)} mii lei`
  return `${Math.round(v).toLocaleString('ro-RO')} lei`
}
const day = (d) => (d ? d.split('-').reverse().join('.') : '-')
const quarter = (q) => (q ? `T${q.slice(5)} ${q.slice(0, 4)}` : '')
// Quarters between the first and last loaded that the index lacks.
function gaps(qs) {
  const out = []
  if (!qs?.length) return out
  let y = Number(qs[0].slice(0, 4))
  let q = Number(qs[0].slice(5))
  const end = qs[qs.length - 1]
  for (let i = 0; i < 40 && `${y}Q${q}` !== end; i++) {
    if (!qs.includes(`${y}Q${q}`)) out.push(`${y}Q${q}`)
    if (++q > 4) { q = 1; y++ }
  }
  return out
}

export default function ContractsBox({ cui }) {
  const [res, setRes] = useState(null)
  const [all, setAll] = useState(false)

  useEffect(() => {
    let live = true
    setRes(null)
    setAll(false)
    pastLimit(() => anafFetch(`/api/anaf/company/${cui}/contracts?limit=50`), sleepWait({ before: () => live }))
      .then(r => r.json())
      .then(b => { if (live) setRes(b?.success ? b.data : { error: true }) })
      .catch(() => { if (live) setRes({ error: true }) })
    return () => { live = false }
  }, [cui])

  const d = res && !res.error ? res : null
  const rows = d?.latest || []
  const cov = d?.coverage
  return (
    <section className="lp-glass inv-card inv-box" aria-label="Contracte publice">
      <h3>Contracte publice</h3>
      {!res && <p className="flex items-center gap-2"><Loader2 size={13} className="animate-spin" /> Citim contractele din SEAP...</p>}
      {res?.error && <p>Contractele publice nu pot fi citite acum.</p>}
      {d && d.contracts === 0 && <p>Firma nu apare ca ofertant câștigător în contractele publicate în SEAP în perioada acoperită.</p>}
      {d && d.contracts > 0 && (
        <>
          <p>
            {d.contracts.toLocaleString('ro-RO')} {d.contracts === 1 ? 'contract câștigat' : 'contracte câștigate'} de la {d.authorities} {d.authorities === 1 ? 'autoritate' : 'autorități'}, în valoare de {lei(d.value)}.
            {d.inConsortium > 0 && <> {d.inConsortium} în asociere: acolo suma e a întregului contract. Singură: {lei(d.valueAlone)}.</>}
          </p>
          {d.topAuthorities?.length > 1 && (
            <div className="inv-fisc">
              {d.topAuthorities.slice(0, 3).map(a => (
                <div key={`${a.cui}-${a.name}`} className="inv-fisc-row"><span>{a.name}</span><b className="num">{lei(a.value)}</b></div>
              ))}
            </div>
          )}
          <div className="inv-cases">
            {(all ? rows : rows.slice(0, SHOWN)).map((c, i) => (
              <div key={`${c.awardNotice}-${c.contractNo}-${i}`} className="inv-case">
                <div className="inv-case-h"><b>{lei(c.value)}</b><span className="inv-hint">{day(c.date)}</span></div>
                <div className="inv-case-o">{c.object || 'Obiect nespecificat'}</div>
                <div className="inv-hint">{c.authority}{c.partners > 0 ? ` · în asociere cu ${c.partners} ${c.partners === 1 ? 'firmă' : 'firme'}` : ''}</div>
              </div>
            ))}
          </div>
          {rows.length > SHOWN && (
            <button type="button" className="lp-btn-outline inv-btn sm self-start" onClick={() => setAll(v => !v)}>
              {all ? 'Arată mai puține' : `Arată ultimele ${rows.length}`}
            </button>
          )}
        </>
      )}
      {cov?.from && (
        <div className="inv-hint">
          Sursa: SEAP (e-licitatie.ro), prin data.gov.ro · contracte publicate {quarter(cov.from)} - {quarter(cov.to)}
          {gaps(cov.quarters).length > 0 && `, fără ${gaps(cov.quarters).map(quarter).join(', ')}`}
        </div>
      )}
    </section>
  )
}
