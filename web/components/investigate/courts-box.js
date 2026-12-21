'use client'

import { useCallback, useEffect, useState } from 'react'
import { Loader2, RefreshCw } from 'lucide-react'
import { anafFetch } from '@/lib/investigate-client'
import { pastLimit, sleepWait } from '@/lib/past-limit'

// Court cases where the firm itself is a party, from the Ministry of
// Justice portal through the data server (paianjenul-api/courts.py). A firm
// never asked about takes a few seconds; one with thousands of cases comes
// back 'pending' and the box asks again until the server has them all.
const POLL_MS = 5000
const POLLS = 24
const SHOWN = 5
const day = (d) => (d ? d.split('-').reverse().join('.') : null)

function CaseRow({ c }) {
  return (
    <div className="inv-case">
      <div className="inv-case-h"><b>{c.number}</b><span className="inv-hint">{c.court}</span></div>
      {c.object && <div className="inv-case-o">{c.object}</div>}
      <div className="inv-tags">
        <span className={c.side === 'against' ? 'bad' : ''}>{c.role}</span>
        {c.category && <span>{c.category}</span>}
        {c.stage && <span>{c.stage}</span>}
      </div>
      {c.nextHearing
        ? <div className="inv-hint">Termen următor: {day(c.nextHearing)}</div>
        : c.lastRuling && <div className="inv-hint">Ultima soluție, {day(c.lastRuling.date)}: {c.lastRuling.solution}</div>}
    </div>
  )
}

export default function CourtsBox({ cui }) {
  const [res, setRes] = useState(null)
  const [all, setAll] = useState(false)

  const load = useCallback(async (isLive) => {
    setRes(null)
    for (let i = 0; i < POLLS; i++) {
      try {
        const r = await pastLimit(() => anafFetch(`/api/anaf/company/${cui}/courts?limit=200`), sleepWait({ before: isLive }))
        const body = await r.json()
        if (!isLive()) return
        if (!body?.success) { setRes({ error: true }); return }
        if (body.data.status !== 'pending') { setRes(body.data); return }
        setRes(body.data)
      } catch {
        if (isLive()) setRes({ error: true })
        return
      }
      await new Promise(ok => setTimeout(ok, POLL_MS))
      if (!isLive()) return
    }
    setRes(prev => (prev?.status === 'pending' ? { ...prev, status: 'slow' } : prev))
  }, [cui])

  useEffect(() => {
    let live = true
    setAll(false)
    load(() => live)
    return () => { live = false }
  }, [load])

  const d = res && !res.error ? res : null
  const cases = d?.cases || []
  const sides = [d?.asPlaintiff && `reclamantă sau creditoare în ${d.asPlaintiff}`,
    d?.asDefendant && `pârâtă, debitoare sau intimată în ${d.asDefendant}`].filter(Boolean).join('; ')
  return (
    <section className="lp-glass inv-card inv-box" aria-label="Dosare în instanță">
      <h3>Dosare în instanță</h3>
      {(!res || (d?.status === 'pending' && cases.length === 0)) && (
        <p className="flex items-center gap-2"><Loader2 size={13} className="animate-spin" /> Căutăm dosarele pe portal.just.ro...</p>
      )}
      {(res?.error || d?.status === 'error') && (
        <>
          <p>Portalul instanțelor nu răspunde acum.</p>
          <button type="button" className="lp-btn-outline inv-btn sm self-start" onClick={() => load(() => true)}><RefreshCw size={13} /> Încearcă din nou</button>
        </>
      )}
      {d && d.status !== 'pending' && d.status !== 'error' && d.total === 0 && (
        <p>Nu am găsit pe portal.just.ro dosare în care firma să fie parte.</p>
      )}
      {d && d.total > 0 && (
        <>
          <p>
            {d.total} {d.total === 1 ? 'dosar' : 'dosare'} în care firma e parte
            {d.upcoming > 0 && <>, {d.upcoming} cu termen viitor</>}.
            {sides && <>{' '}{sides[0].toUpperCase()}{sides.slice(1)}.</>}
          </p>
          <div className="inv-cases">
            {(all ? cases : cases.slice(0, SHOWN)).map(c => <CaseRow key={`${c.number}|${c.court}|${c.stage}`} c={c} />)}
          </div>
          {cases.length > SHOWN && (
            <button type="button" className="lp-btn-outline inv-btn sm self-start" onClick={() => setAll(v => !v)}>
              {all ? 'Arată mai puține' : `Arată ${cases.length === d.total ? 'toate cele' : 'primele'} ${cases.length}`}
            </button>
          )}
        </>
      )}
      {d?.status === 'pending' && cases.length > 0 && <p className="inv-hint">Încă citim restul dosarelor...</p>}
      {d?.status === 'slow' && <p className="inv-hint">Firma are multe dosare și căutarea continuă. Redeschide fișa peste câteva minute.</p>}
      {d?.status === 'truncated' && <p className="inv-hint">Firma are peste 1.000 de dosare într-un singur interval; lista poate fi incompletă.</p>}
      {d?.checkedAt && <div className="inv-hint">Sursa: portal.just.ro (Ministerul Justiției) · verificat {day(d.checkedAt)}</div>}
    </section>
  )
}
