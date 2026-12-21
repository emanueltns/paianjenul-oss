'use client'

import { Building2, ChevronRight, Loader2, SlidersHorizontal } from 'lucide-react'
import { displayCui, isActiveCompany, initials, hasNamesake } from '@/lib/investigate-client'
import { StatusPill, ActiveSwitch } from './bits'

export default function ResultsList({ query, personResults, searchResults, isSearching, throttled, failed, activeOnly, setActiveOnly, onOpenPerson, onOpenCompany, onShowAdvanced }) {
  const firms = activeOnly ? searchResults.filter(isActiveCompany) : searchResults
  const hiddenFirms = searchResults.length - firms.length
  return (
    <div className="inv-wrap inv-res">
      <div className="min-w-0">
        <div className="inv-res-head">
          <h2>Rezultate pentru <span className="q">„{query}”</span></h2>
          <ActiveSwitch on={activeOnly} onChange={setActiveOnly} />
        </div>
        {isSearching && <div className="inv-loading"><Loader2 size={16} className="animate-spin" /> Se caută...{throttled && ' Limita de cereri pe minut e atinsă, reiau în curând.'}</div>}
        {!isSearching && failed && (
          <div className="lp-glass inv-card inv-empty" role="status">
            {personResults.length === 0 && searchResults.length === 0
              ? 'Căutarea nu a putut fi făcută acum. Încearcă din nou peste un minut.'
              : 'O parte din rezultate nu au putut fi citite acum. Încearcă din nou peste un minut.'}
          </div>
        )}
        {!isSearching && !failed && personResults.length === 0 && searchResults.length === 0 && (
          <div className="lp-glass inv-card inv-empty">Niciun rezultat. Încearcă numele complet sau CUI-ul.</div>
        )}
        {!isSearching && personResults.length > 0 && (
          <section className="lp-glass inv-card inv-group" aria-label="Persoane">
            <div className="inv-group-h"><span className="inv-kicker">Persoane · {personResults.length}</span><span className="inv-hint">apasă pentru fișa persoanei</span></div>
            {personResults.map((p, i) => {
              const active = p.companies.filter(isActiveCompany).length
              const top = (activeOnly ? p.companies.filter(isActiveCompany) : p.companies)[0]
              return (
                <button key={`${p.name}-${i}`} type="button" className="inv-row" onClick={() => onOpenPerson(p)}>
                  <span className="who">
                    <span className="inv-ini" aria-hidden="true">{initials(p.name)}</span>
                    <span className="min-w-0">
                      <span className="nm block">{p.name}</span>
                      <span className="sub block">{p.birthPlace && hasNamesake(p, personResults) ? `${p.birthPlace} · ` : ''}{top ? `${top.companyName}${top.role ? ` · ${top.role}` : ''}` : 'fără firme active'}</span>
                    </span>
                  </span>
                  <span className="meta cui">{p.companies.length} {p.companies.length === 1 ? 'firmă' : 'firme'} · {active} active</span>
                  <ChevronRight size={16} style={{ color: 'var(--lp-accent-ink)' }} aria-hidden="true" />
                </button>
              )
            })}
          </section>
        )}
        {!isSearching && searchResults.length > 0 && (
          <section className="lp-glass inv-card inv-group" aria-label="Firme">
            <div className="inv-group-h">
              <span className="inv-kicker">Firme · {firms.length}</span>
              {hiddenFirms > 0 && <span className="inv-hint">{hiddenFirms} inactive ascunse</span>}
            </div>
            {firms.map(r => (
              <button key={r.cui} type="button" className="inv-row" onClick={() => onOpenCompany(r.cui)}>
                <span className="who">
                  <span className="inv-ini co" aria-hidden="true"><Building2 size={15} /></span>
                  <span className="min-w-0">
                    <span className="nm block">{r.name}</span>
                    <span className="sub block">{r.county || ''}{r.county ? ' · ' : ''}{displayCui(r.cui)}</span>
                  </span>
                </span>
                <span className="meta cui">{displayCui(r.cui)}</span>
                <StatusPill label={r.statusLabel} />
              </button>
            ))}
            {firms.length === 0 && <div className="inv-empty">Toate firmele găsite sunt inactive. Oprește comutatorul ca să le vezi.</div>}
          </section>
        )}
      </div>
      <aside className="inv-side">
        <div className="lp-glass inv-card">
          <h3>Nu găsești firma?</h3>
          <p>Caută după CUI pentru potrivire exactă sau filtrează după județ, CAEN și cifră de afaceri.</p>
          <button type="button" className="lp-btn-outline inv-btn sm self-start" onClick={onShowAdvanced}>
            <SlidersHorizontal size={13} aria-hidden="true" /> Explorare avansată <span className="inv-pro-tag">PRO</span>
          </button>
        </div>
        <div className="lp-glass inv-card">
          <h3>Legendă stare</h3>
          <div className="flex flex-col gap-2">
            <span className="flex items-center gap-2"><StatusPill label="În funcțiune" /> <span className="inv-hint">în funcțiune</span></span>
            <span className="flex items-center gap-2"><StatusPill label="Sechestru" /> <span className="inv-hint">sechestru, suspendare</span></span>
            <span className="flex items-center gap-2"><StatusPill label="Radiată" /> <span className="inv-hint">nu mai există</span></span>
          </div>
        </div>
      </aside>
    </div>
  )
}
