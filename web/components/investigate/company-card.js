'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import { ArrowRight, ExternalLink, Loader2, Lock, RefreshCw } from 'lucide-react'
import { WatchButton, openAccountDialog } from '@/components/account'
import { displayCui, fetchFinancialYears, initials, isPublicCui } from '@/lib/investigate-client'
import { sleepWait } from '@/lib/past-limit'
import { firmPath } from '@/lib/firm-path'
import { LOCKED_HINT, shownName } from '@/lib/person-roles'
import { StatusPill } from './bits'
import { ViesBlock, HqSatelliteSection, satelliteVisible } from './pro-blocks'
import { RiskButton, RiskResult } from './risk-block'
import SanctionsBox from './sanctions-box'
import FiscalBox from './fiscal-box'
import CourtsBox from './courts-box'
import ContractsBox from './contracts-box'
import CompanyHistoryBox from './company-history'
import ReportButton from './report-button'
import { useFeatureFlags } from '@/lib/feature-flags'
import ClickEvents from '@/components/click-events'
import RolsyncPromo from '@/components/rolsync-promo'
import CardGrid from '@/components/card-grid'

export { LOCKED_HINT }

const nf = new Intl.NumberFormat('ro-RO')
const big = (v) => {
  if (v == null) return '-'
  const a = Math.abs(v)
  const f = (n) => n.toLocaleString('ro-RO', { maximumFractionDigits: 1, minimumFractionDigits: n < 100 ? 1 : 0 })
  if (a >= 1e9) return `${f(v / 1e9)} mld.`
  if (a >= 1e6) return `${f(v / 1e6)} mil.`
  if (a >= 1e3) return `${f(v / 1e3)} mii`
  return nf.format(v)
}
const METRICS = [
  { id: 'revenue', label: 'Cifră afaceri', pick: y => y.revenue, fmt: big },
  { id: 'net', label: 'Profit net', pick: y => y.profit - y.loss, fmt: big },
  { id: 'employees', label: 'Angajați', pick: y => y.employees, fmt: v => nf.format(v) },
]
const PEOPLE_SHOWN = 6

function Delta({ cur, prev, unit = '%' }) {
  if (cur == null || prev == null || prev === 0) return <span className="d">&nbsp;</span>
  if (unit === 'abs') {
    const d = cur - prev
    return <span className={`d ${d >= 0 ? 'up' : 'down'}`}>{d >= 0 ? '▲' : '▼'} {nf.format(Math.abs(d))} vs anul anterior</span>
  }
  const pct = ((cur - prev) / Math.abs(prev)) * 100
  return <span className={`d ${pct >= 0 ? 'up' : 'down'}`}>{pct >= 0 ? '▲' : '▼'} {Math.abs(pct).toLocaleString('ro-RO', { maximumFractionDigits: 1 })}% vs anul anterior</span>
}

// Static preview of the company's first ring, drawn from data already on the
// card: the company in the middle, its administrators around it. A person who
// objected keeps a circle with the initials, as on the full network.
function MiniNetwork({ name, admins, onOpen }) {
  const shown = admins.slice(0, 8)
  const pts = shown.map((a, i) => {
    const ang = (-Math.PI / 2) + (2 * Math.PI * i) / Math.max(shown.length, 1)
    return { a, x: 150 + 108 * Math.cos(ang), y: 100 + 72 * Math.sin(ang) }
  })
  return (
    <button type="button" className="mini" onClick={onOpen} aria-label="Deschide rețeaua firmei">
      <svg viewBox="0 0 300 200" width="100%" height="100%" aria-hidden="true">
        {pts.map((p, i) => <line key={i} x1="150" y1="100" x2={p.x} y2={p.y} stroke="var(--lp-accent)" strokeWidth="1.2" opacity=".7" />)}
        {pts.map((p, i) => (
          <g key={`n${i}`}>
            <circle cx={p.x} cy={p.y} r="11" fill="var(--lp-seg)" stroke="var(--lp-line-3)" />
            <text x={p.x} y={p.y + 3} textAnchor="middle" fontSize="8" fontFamily="Geist Mono, monospace" fill="var(--lp-text)">{initials(shownName(p.a))}</text>
          </g>
        ))}
        <rect x="100" y="86" width="100" height="28" rx="2" fill="var(--lp-note)" stroke="var(--lp-accent)" strokeWidth="1.5" />
        <text x="150" y="104" textAnchor="middle" fontSize="8.5" fontWeight="700" fill="#15171a">{name.length > 20 ? `${name.slice(0, 19)}…` : name}</text>
      </svg>
    </button>
  )
}

export default function CompanyCard({ cui, state, onRetry, onNetwork, onOpenPerson, isPro, vies, sanctions, onCheckSanctions, riskAnalysis, loadingRisk, onRunRisk }) {
  const company = state?.data
  const flags = useFeatureFlags()
  const [years, setYears] = useState(null)
  const [metric, setMetric] = useState('revenue')
  const [allPeople, setAllPeople] = useState(false)
  const [riskOpen, setRiskOpen] = useState(false)
  const riskRef = useRef(null)
  const sanctionsAsked = useRef(null)
  const risk = company && riskAnalysis?.cui === company.cui ? riskAnalysis : null

  useEffect(() => { setRiskOpen(false) }, [company?.cui])
  useEffect(() => { if (riskOpen) riskRef.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }) }, [riskOpen])

  useEffect(() => {
    if (!company) return
    let live = true
    setYears(null)
    fetchFinancialYears(company.cui, sleepWait({ before: () => live })).then(y => { if (live) setYears(y) }).catch(() => { if (live) setYears(false) })
    return () => { live = false }
  }, [company])

  // The sanctions index is our own and cheap, so the card asks on open, once
  // per name, without an analytics event.
  useEffect(() => {
    if (!company?.name || sanctionsAsked.current === company.name) return
    sanctionsAsked.current = company.name
    onCheckSanctions(company.name, { silent: true })
  }, [company?.name, onCheckSanctions])

  const toggleRisk = () => {
    if (riskOpen) { setRiskOpen(false); return }
    setRiskOpen(true)
    if (!risk || risk.error) onRunRisk()
  }

  const chartYears = useMemo(() => years || [], [years])
  const latest = chartYears[chartYears.length - 1]
  const prev = chartYears[chartYears.length - 2]

  if (!state || state.loading) {
    return <div className="inv-wrap"><div className="inv-loading"><Loader2 size={16} className="animate-spin" /> Se încarcă fișa firmei...{state?.throttled && ' Limita de cereri pe minut e atinsă, reiau în curând.'}</div></div>
  }
  if (state.error || !company) {
    return (
      <div className="inv-wrap inv-cardpage">
        <div className="lp-glass inv-card inv-empty">
          <p>Firma nu a putut fi încărcată acum.</p>
          <button type="button" className="lp-btn-outline inv-btn sm mt-3" onClick={onRetry}><RefreshCw size={13} /> Încearcă din nou</button>
        </div>
      </div>
    )
  }

  const admins = company.administrators || []
  const caenLine = company.caenCode
    ? `CAEN ${company.caenCode}`
    : latest?.caen ? `CAEN ${String(latest.caen).padStart(4, '0')}${latest.caenName ? ` · ${latest.caenName}` : ''}` : null
  const m = METRICS.find(x => x.id === metric)
  const series = chartYears.map(y => m.pick(y))
  const max = Math.max(1, ...series.map(v => Math.abs(v))) * 1.12
  const publicCui = isPublicCui(company.cui)
  const showSatellite = satelliteVisible({ lat: company.lat, lng: company.lng, geoPrecision: company.geoPrecision, isPro })

  return (
    <div className="inv-wrap inv-cardpage">
      <header className="lp-glass inv-card inv-id">
        <div className="inv-id-top"><span>Dosar nr. {publicCui ? company.cui : 'CNP ascuns'}</span><span>Surse: ONRC, ANAF</span></div>
        <div className="inv-id-main co">
          <div className="l">
            <div className="flex flex-wrap items-center gap-2.5">
              <StatusPill label={company.onrcStatusLabel} />
              {flags['anaf-status'] && company.inactive && <span className="inv-pill bad" title="Declarată inactivă fiscal de ANAF"><i aria-hidden="true" />Inactivă ANAF</span>}
              {caenLine && <span className="caen">{caenLine}</span>}
            </div>
            <h1>{company.name}</h1>
            {company.onrcStatusLabel && <span className="inv-hint">{company.onrcStatusLabel}</span>}
          </div>
          <div className="inv-id-icons">
            {isPublicCui(company.cui) && <WatchButton cui={company.cui} name={company.name} iconOnly />}
            <ReportButton cui={company.cui} />
            {publicCui && (
              <a className="inv-icon-btn" href={firmPath(company.cui, company.name)}
                title="Pagina publică a firmei" aria-label="Pagina publică a firmei"><ExternalLink size={16} aria-hidden="true" /></a>
            )}
          </div>
        </div>
        <div className="inv-facts">
          <div><span className="inv-kicker">CUI</span><span className="lp-mono">{displayCui(company.cui).replace(/^CUI /, '')}</span></div>
          <div><span className="inv-kicker">Nr. ONRC</span><span className="lp-mono">{company.reg || '-'}</span></div>
          <div><span className="inv-kicker">Înregistrată</span><span>{[company.registrationDate, company.legalForm].filter(Boolean).join(' · ') || '-'}</span></div>
          <div><span className="inv-kicker">Sediu</span><span>{company.address || company.locality || '-'}</span></div>
          {company.euBranches?.length > 0 && (
            <div><span className="inv-kicker">Sucursale în UE</span><span>{[...new Set(company.euBranches.map(b => b.country).filter(Boolean))].join(', ')}</span></div>
          )}
        </div>
      </header>

      {/* The figures and the ROLSync promo come right under the firm's name,
          so the promo is in the first screen on a laptop, as on the /firma
          pages; "investigate" keeps its events apart from theirs. */}
      <ClickEvents />
      <div className="inv-top">
        <section className="inv-kpis" aria-label="Indicatori">
          <div className="lp-glass inv-card inv-kpi"><span className="inv-kicker">Cifră de afaceri {latest?.year || ''}</span><span className="v">{years === null ? '…' : latest ? big(latest.revenue) : '-'}</span><Delta cur={latest?.revenue} prev={prev?.revenue} /></div>
          <div className="lp-glass inv-card inv-kpi"><span className="inv-kicker">Profit net {latest?.year || ''}</span><span className="v">{years === null ? '…' : latest ? big(latest.profit - latest.loss) : '-'}</span><Delta cur={latest ? latest.profit - latest.loss : null} prev={prev ? prev.profit - prev.loss : null} /></div>
          <div className="lp-glass inv-card inv-kpi"><span className="inv-kicker">Angajați</span><span className="v">{years === null ? '…' : latest ? nf.format(latest.employees) : '-'}</span><Delta cur={latest?.employees} prev={prev?.employees} unit="abs" /></div>
          <div className="lp-glass inv-card inv-kpi"><span className="inv-kicker">Persoane în conducere</span><span className="v">{admins.length}</span><span className="d">din registrul ONRC</span></div>
        </section>
        <RolsyncPromo source="investigate" cui={company.cui} />
      </div>

      <div className="inv-netrow">
        <section className="lp-glass inv-card inv-netprev">
          <div className="inv-sec-h"><h2>Rețeaua</h2><span className="inv-hint">{admins.length} {admins.length === 1 ? 'persoană' : 'persoane'} în primul cerc</span></div>
          <MiniNetwork name={company.name} admins={admins} onOpen={onNetwork} />
          <div className="flex flex-col gap-2" style={{ padding: '12px 14px' }}>
            <button type="button" className="lp-btn inv-btn w-full" onClick={onNetwork}>Vezi rețeaua <ArrowRight size={15} aria-hidden="true" /></button>
            <RiskButton className="w-full" onRun={toggleRisk} loading={loadingRisk === company.cui && !riskOpen}
              label={riskOpen ? 'Ascunde analiza de risc' : 'Analiza de risc'} aria-expanded={riskOpen} aria-controls="inv-risk" />
          </div>
        </section>
        {showSatellite && (
          <section className="lp-glass inv-card inv-box">
            <HqSatelliteSection key={company.cui} cui={company.cui} separator={false} lat={company.lat} lng={company.lng}
              geoPrecision={company.geoPrecision} locality={company.locality} />
          </section>
        )}
      </div>

      {riskOpen && (
        <section id="inv-risk" ref={riskRef} className="lp-glass inv-card inv-box" aria-label="Analiza de risc" aria-live="polite">
          <h3>Analiza de risc</h3>
          {risk ? <RiskResult result={risk} onRetry={onRunRisk} />
            : loadingRisk === company.cui ? <p className="flex items-center gap-2"><Loader2 size={13} className="animate-spin" aria-hidden="true" /> Verificăm registrul, ANAF, instanțele și bilanțurile...</p>
            : <RiskButton className="sm self-start" onRun={onRunRisk} />}
        </section>
      )}

      {/* One grid for the boxes: each one goes under the column that ends
          higher, so the courts and contracts lists leave no empty half page
          beside them. On a phone they keep this order in one column. */}
      <CardGrid>
        <section className="lp-glass inv-card">
          <div className="inv-sec-h"><h2>Bilanț pe {chartYears.length || 6} ani</h2>
            <div className="lp-seg" role="group" aria-label="Indicator">
              {METRICS.map(x => <button key={x.id} type="button" aria-pressed={metric === x.id} onClick={() => setMetric(x.id)}>{x.label}</button>)}
            </div>
          </div>
          {years === null && <div className="inv-loading"><Loader2 size={14} className="animate-spin" /> Se încarcă bilanțurile...</div>}
          {years && years.length === 0 && <div className="inv-empty">Nu sunt disponibile date financiare pentru această firmă.</div>}
          {years === false && <div className="inv-empty">Bilanțurile nu pot fi citite acum. Redeschide fișa peste un minut.</div>}
          {chartYears.length > 0 && (
            <>
              <div className="inv-chart" style={{ gridTemplateColumns: `repeat(${chartYears.length}, minmax(0, 1fr))` }}>
                {chartYears.map((y, i) => {
                  const v = series[i]
                  return (
                    <div key={y.year} className={`inv-bar ${i === chartYears.length - 1 ? 'hi' : ''}`} title={`${y.year}: ${m.fmt(v)}`}>
                      <span className="lb">{m.fmt(v)}</span>
                      <div className={`b ${v < 0 ? 'neg' : ''}`} style={{ height: `${((Math.abs(v) / max) * 100).toFixed(1)}%` }} />
                    </div>
                  )
                })}
              </div>
              <div className="inv-years" style={{ gridTemplateColumns: `repeat(${chartYears.length}, minmax(0, 1fr))` }}>
                {chartYears.map(y => <span key={y.year}>{y.year}</span>)}
              </div>
            </>
          )}
          <div className="inv-src">Sursa: bilanțuri ANAF · valori în RON</div>
        </section>

        <section className="lp-glass inv-card inv-people" aria-label="Oameni">
          <div className="inv-sec-h"><h2>Oameni</h2><span className="inv-hint">apasă pe un nume pentru fișa persoanei</span></div>
          {admins.length > 0 ? (
            <>
              <div className="ph inv-kicker"><span>Nume</span><span>Rol</span><span style={{ textAlign: 'right' }}>Fișa</span></div>
              {(allPeople ? admins : admins.slice(0, PEOPLE_SHOWN)).map((a, i) => (a.hidden ? (
                <div key={`hidden-${i}`} className="pr hidden">
                  <span className="flex min-w-0 items-center gap-2.5"><b>{a.initials || 'Administrator ascuns la cerere'}</b></span>
                  <span className="role">{a.role || '-'}</span>
                  <span />
                </div>
              ) : a.locked ? (
                <button key={`locked-${i}`} type="button" className="pr" title={LOCKED_HINT} onClick={() => openAccountDialog('upgrade')}>
                  <span className="flex min-w-0 items-center gap-2.5"><span className="inv-ini" aria-hidden="true">{initials(a.initials)}</span><b>{a.initials}</b><Lock size={13} className="shrink-0 opacity-70" aria-label={LOCKED_HINT} /></span>
                  <span className="role">{a.role || '-'}</span>
                  <span className="more">Pro →</span>
                </button>
              ) : (
                <button key={`${a.name}-${i}`} type="button" className="pr" onClick={() => onOpenPerson({ name: a.name, personKey: a.personKey, anchorCui: cui })}>
                  <span className="flex min-w-0 items-center gap-2.5"><span className="inv-ini" aria-hidden="true">{initials(a.name)}</span><b>{a.name}</b></span>
                  <span className="role">{a.role || '-'}</span>
                  <span className="more">deschide →</span>
                </button>
              )))}
              {admins.length > PEOPLE_SHOWN && (
                <div className="inv-foot">
                  <span className="inv-hint">{allPeople ? admins.length : PEOPLE_SHOWN} din {admins.length} afișați</span>
                  <button type="button" className="lp-btn-outline inv-btn sm" onClick={() => setAllPeople(v => !v)}>{allPeople ? 'Arată mai puțini' : `Arată toți cei ${admins.length}`}</button>
                </div>
              )}
            </>
          ) : <div className="inv-empty">Registrul nu listează administratori pentru această firmă.</div>}
          <div className="inv-src">Date publice ONRC. Baza legală: interes legitim (Art. 6.1.f GDPR).</div>
        </section>
        {publicCui && flags['anaf-status'] && <FiscalBox fiscal={company.fiscal} />}
        <SanctionsBox name={company.name} result={sanctions} onCheck={() => onCheckSanctions(company.name)} />
        {publicCui && flags['court-cases'] && <CourtsBox cui={company.cui} />}
        {publicCui && flags['public-contracts'] && <ContractsBox cui={company.cui} />}
        {publicCui && flags['company-history'] && <CompanyHistoryBox cui={company.cui} />}
        <section className="lp-glass inv-card inv-box">
          <h3>TVA intracomunitar (VIES) {!isPro && <span className="inv-pro-tag">PRO</span>}</h3>
          <ViesBlock vies={vies} />
        </section>
      </CardGrid>
    </div>
  )
}
