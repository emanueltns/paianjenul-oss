'use client'

import { useEffect, useState } from 'react'
import { Loader2 } from 'lucide-react'
import { anafFetch, useProStatus } from '@/lib/investigate-client'
import ProGate from './pro-gate'

// What changed in the firm from one month to the next, read from the data
// server's monthly ONRC archive (paianjenul-api/history.py). A Pro line: a
// free visitor sees the gate over a drawn preview and causes no request, and
// the route answers 402 to anyone without the plan anyway. A person hidden on
// request (GDPR) arrives with initials instead of a name and reads as on the
// card.
const SHOWN = 4
const HIDDEN = 'Administrator ascuns la cerere'
const MONTH_NAMES = ['ianuarie', 'februarie', 'martie', 'aprilie', 'mai', 'iunie', 'iulie',
  'august', 'septembrie', 'octombrie', 'noiembrie', 'decembrie']
const FIELD_NAMES = {
  administrators: 'administratori', status: 'stare', name: 'denumire',
  address: 'sediu', caen: 'CAEN', legalForm: 'formă juridică',
}
const TAGS = { status: 'stare', name: 'denumire', address: 'sediu', caen: 'CAEN', legalForm: 'formă juridică' }

const day = (d) => (d ? d.split('-').reverse().join('.') : '-')
const monthLabel = (m) => {
  const [year, n] = String(m).split('-')
  return MONTH_NAMES[Number(n) - 1] ? `${MONTH_NAMES[Number(n) - 1]} ${year}` : m
}
const listText = (items) => (items.length > 1 ? `${items.slice(0, -1).join(', ')} și ${items[items.length - 1]}` : items.join(''))

function change(c) {
  if (c.field === 'registry') return c.change === 'appeared' ? ['nouă', 'Apare pentru prima dată în registru'] : ['dispare', 'Nu mai apare în registru']
  if (c.field === 'administrators') {
    const who = c.hidden ? (c.initials || HIDDEN) : c.name
    if (c.change === 'added') return ['intră', `${who} · ${c.role}`]
    if (c.change === 'removed') return ['iese', `${who} · ${c.role}`]
    return ['rol', `${who}: ${c.from} → ${c.to}`]
  }
  return [TAGS[c.field] || c.field, `${c.from || 'necompletat'} → ${c.to || 'necompletat'}`]
}

function MonthRow({ m }) {
  return (
    <div className="inv-case">
      <div className="inv-case-h">
        <b>{monthLabel(m.month)}</b>
        <span className="inv-hint">{m.current ? `actual · date din ${day(m.asOf)}` : `date din ${day(m.asOf)}`}</span>
      </div>
      {m.baseline && <div className="inv-case-o">Prima lună din istoric: de aici pornește comparația.</div>}
      {!m.baseline && m.changes.length === 0 && (
        <div className="inv-case-o">
          {m.compared.length
            ? `Nicio schimbare la ${listText(m.compared.map(f => FIELD_NAMES[f] || f))}.`
            : 'Nu am putut compara această lună cu cea anterioară.'}
        </div>
      )}
      {m.changes.map((c, i) => {
        const [tag, text] = change(c)
        return (
          <div key={`${c.field}-${c.change || ''}-${c.name || ''}-${i}`} className="flex items-baseline gap-2">
            <span className="inv-tags shrink-0"><span>{tag}</span></span>
            <span className="inv-case-o">{text}</span>
          </div>
        )
      })}
    </div>
  )
}

const PREVIEW = (
  <div className="inv-cases">
    <MonthRow m={{ month: '2026-10', asOf: '2026-10-24', current: true, changes: [{ field: 'administrators', change: 'added', name: 'NUME PRENUME', role: 'Administrator' }] }} />
    <MonthRow m={{ month: '2026-09', asOf: '2026-09-10', changes: [{ field: 'status', from: 'În funcțiune', to: 'Dizolvare' }] }} />
  </div>
)

export default function CompanyHistoryBox({ cui }) {
  const isPro = useProStatus()
  const [res, setRes] = useState(null)
  const [all, setAll] = useState(false)

  useEffect(() => {
    if (!isPro) return
    let live = true
    setRes(null)
    setAll(false)
    anafFetch(`/api/history/${cui}`)
      .then(async r => ({ status: r.status, body: await r.json().catch(() => null) }))
      .then(({ status, body }) => {
        if (!live) return
        if (status === 402) setRes({ locked: true })
        else if (body?.disabled) setRes({ disabled: true })
        else setRes(body?.success ? body.data : { error: true })
      })
      .catch(() => { if (live) setRes({ error: true }) })
    return () => { live = false }
  }, [cui, isPro])

  if (res?.disabled) return null
  const locked = !isPro || res?.locked
  const months = (!locked && res?.months) || []
  const partial = months.some(m => !m.baseline && !m.compared.includes('registry')
    && m.compared.length < Object.keys(FIELD_NAMES).length)
  return (
    <section className="lp-glass inv-card inv-box" aria-label="Istoric lunar">
      <h3>Istoric lunar {locked && <span className="inv-pro-tag">PRO</span>}</h3>
      {locked && (
        <ProGate isPro={false} title="Istoric lună de lună"
          text="Ce s-a schimbat în firmă de la o lună la alta: administratori, stare, denumire, sediu, CAEN."
          preview={PREVIEW} />
      )}
      {!locked && !res && <p className="flex items-center gap-2"><Loader2 size={13} className="animate-spin" /> Citim arhiva lunară a registrului...</p>}
      {!locked && res?.error && <p>Istoricul nu poate fi citit acum. Încearcă din nou în câteva minute.</p>}
      {months.length > 0 && (
        <>
          <p>Ce s-a schimbat în registrul comerțului de la o lună la alta, cea mai recentă prima.</p>
          <div className="inv-cases">
            {(all ? months : months.slice(0, SHOWN)).map(m => <MonthRow key={`${m.month}-${m.asOf}`} m={m} />)}
          </div>
          {months.length > SHOWN && (
            <button type="button" className="lp-btn-outline inv-btn sm self-start" onClick={() => setAll(v => !v)}>
              {all ? 'Arată mai puține' : `Arată toate cele ${months.length} luni`}
            </button>
          )}
          {partial && <div className="inv-hint">O lună se compară cu cea anterioară doar pe ce au păstrat amândouă; la lunile fără schimbări scrie ce am comparat.</div>}
          <div className="inv-hint">Sursa: registrul comerțului (ONRC), arhiva lunară paianjenul.ro</div>
        </>
      )}
    </section>
  )
}
