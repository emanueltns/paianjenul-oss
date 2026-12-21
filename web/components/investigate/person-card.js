'use client'

import { useEffect, useRef } from 'react'
import { ArrowRight, Loader2, Lock } from 'lucide-react'
import { displayCui, isActiveCompany, hasNamesake } from '@/lib/investigate-client'
import { StatusPill, ActiveSwitch } from './bits'
import { AdminProfitBlock } from './pro-blocks'
import SanctionsBox from './sanctions-box'

export default function PersonCard({ state, activeOnly, setActiveOnly, onOpenCompany, onChoose, onNetwork, expanding, isPro, sanctions, onCheckSanctions }) {
  const person = state?.data
  const asked = useRef(null)
  useEffect(() => {
    if (!person?.name || asked.current === person.name) return
    asked.current = person.name
    onCheckSanctions(person.name, { silent: true })
  }, [person?.name, onCheckSanctions])

  if (!state || state.loading) {
    return <div className="inv-wrap"><div className="inv-loading"><Loader2 size={16} className="animate-spin" /> Se încarcă fișa persoanei...{state?.throttled && ' Limita de cereri pe minut e atinsă, reiau în curând.'}</div></div>
  }
  if (!person && state.choices?.length) {
    return (
      <div className="inv-wrap inv-cardpage">
        <section className="lp-glass inv-card" aria-label="Alege persoana">
          <div className="inv-sec-h"><h2>Persoane numite „{state.name}” în registru</h2></div>
          <p className="inv-pfa-note">
            Registrul deosebește oamenii după data și locul nașterii, iar aici numele singur nu ne spune
            care dintre ei este. Alege persoana căutată.
          </p>
          {state.choices.map((p, i) => (
            <button key={p.personKey || i} type="button" className="inv-firm-row" onClick={() => onChoose(p)}>
              <span className="min-w-0"><b>{p.name}</b>{hasNamesake(p, state.choices) && <span className="inv-hint block">{p.birthPlace ? `Locul nașterii: ${p.birthPlace}` : 'Locul nașterii lipsește din registru'}</span>}</span>
              <span className="role">{p.companies.length} {p.companies.length === 1 ? 'firmă' : 'firme'}</span>
              <ArrowRight size={15} aria-hidden="true" />
            </button>
          ))}
        </section>
      </div>
    )
  }
  if (!person && state.failed) {
    return <div className="inv-wrap inv-cardpage"><div className="lp-glass inv-card inv-empty" role="status">Fișa persoanei nu poate fi citită acum. Încearcă din nou peste un minut.</div></div>
  }
  if (!person) {
    return <div className="inv-wrap inv-cardpage"><div className="lp-glass inv-card inv-empty">Nu am găsit firme pentru „{state.name}” în registru.</div></div>
  }

  const all = person.companies || []
  const active = all.filter(isActiveCompany)
  const shown = activeOnly ? active : all
  const hidden = all.length - shown.length
  const roles = all.reduce((acc, c) => { const r = c.role || 'Rol necunoscut'; acc[r] = (acc[r] || 0) + 1; return acc }, {})

  return (
    <div className="inv-wrap inv-cardpage">
      <header className="lp-glass inv-card inv-id">
        <div className="inv-id-top"><span>Fișa persoanei</span><span>Sursa: ONRC</span></div>
        <div className="inv-id-main">
          <div className="l">
            <div className="flex flex-wrap items-center gap-2.5">
              <span className="inv-pill neutral" title="Nu afișăm niciodată CNP-ul"><Lock size={11} aria-hidden="true" /> CNP ascuns</span>
              <span className="caen">{all.length} {all.length === 1 ? 'firmă' : 'firme'} în registru · {active.length} active{person.personKey && !person.dated ? ' · data nașterii lipsește din registru' : ''}</span>
            </div>
            <h1>{person.name}</h1>
          </div>
          <div className="inv-actions">
            <button type="button" className="lp-btn inv-btn" onClick={() => onNetwork(shown)} disabled={expanding || shown.length === 0}>
              {expanding ? <><Loader2 size={15} className="animate-spin" /> Se încarcă firmele...</> : <>Vezi rețeaua ({shown.length} {activeOnly ? 'active' : 'firme'}) <ArrowRight size={15} aria-hidden="true" /></>}
            </button>
          </div>
        </div>
      </header>
      <div className="inv-two">
        <section className="lp-glass inv-card" aria-label="Firmele persoanei">
          <div className="inv-sec-h"><h2>Firmele persoanei</h2><ActiveSwitch on={activeOnly} onChange={setActiveOnly} /></div>
          {shown.map((c, i) => (
            <button key={`${c.companyCui}-${i}`} type="button" className="inv-firm-row" onClick={() => onOpenCompany(c.companyCui)}>
              <span className="min-w-0"><b>{c.companyName}</b><span className="inv-hint block">{displayCui(c.companyCui)}</span></span>
              <span className="role">{c.role || '-'}</span>
              <StatusPill label={c.statusLabel} />
            </button>
          ))}
          {shown.length === 0 && <div className="inv-empty">Nicio firmă activă. Oprește comutatorul ca să le vezi pe toate.</div>}
          <div className="inv-src">{hidden ? `${hidden} ${hidden === 1 ? 'firmă inactivă ascunsă' : 'firme inactive ascunse'} · oprește comutatorul ca să le vezi` : 'Toate firmele afișate'}</div>
          {(person.sameNamePfas || []).length > 0 && (
            <>
              <div className="inv-sec-h inv-sec-sub"><h2>PFA cu același nume</h2></div>
              <p className="inv-pfa-note">
                Registrul nu leagă un PFA de o persoană anume, așa că acestea pot fi ale altcuiva cu același nume.
                Nu le numărăm printre firmele persoanei și nu apar în rețea.
              </p>
              {person.sameNamePfas.map((c, i) => (
                <button key={`${c.companyCui}-${i}`} type="button" className="inv-firm-row" onClick={() => onOpenCompany(c.companyCui)}>
                  <span className="min-w-0"><b>{c.companyName}</b><span className="inv-hint block">{displayCui(c.companyCui)}</span></span>
                  <span className="role">posibil</span>
                  <StatusPill label={c.statusLabel} />
                </button>
              ))}
            </>
          )}
        </section>
        <div className="inv-col">
          <SanctionsBox name={person.name} result={sanctions} onCheck={() => onCheckSanctions(person.name)} />
          <section className="lp-glass inv-card inv-box">
            <h3>Roluri</h3>
            <div className="inv-tags">{Object.entries(roles).map(([r, n]) => <span key={r}>{r} · {n}</span>)}</div>
            <p style={{ fontSize: 12.5 }}>Persoane cu nume identic pot fi oameni diferiți. Potrivirea se face după datele din registru, nu doar după nume.</p>
          </section>
          <section className="lp-glass inv-card inv-box">
            <h3>Profit administrat (est.) {!isPro && <span className="inv-pro-tag">PRO</span>}</h3>
            <AdminProfitBlock heading={false} companies={shown.map(c => ({ cui: c.companyCui, name: c.companyName }))} />
          </section>
          <p className="inv-note">
            Date publice din Registrul Comerțului (ONRC). Baza legală: interes legitim (Art. 6.1.f GDPR).
          </p>
        </div>
      </div>
    </div>
  )
}
