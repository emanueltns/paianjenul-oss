import { notFound, permanentRedirect } from 'next/navigation'
import { Lock } from 'lucide-react'
import SitePage from '@/components/site/site-page'
import ClickEvents from '@/components/click-events'
import RolsyncPromo, { WhenPromoOff } from '@/components/rolsync-promo'
import { LOCKED_HINT } from '@/lib/person-roles'
import { PUBLIC_DATA_URL } from '@/lib/legal-links'
import {
  SITE, SOURCES, firmPath, parseFirmSlug, isIndexable, isActive, formatLei, faq, structuredData,
  visibleAddress, isSoleTrader, adminRows, dataAsOf, getPublicCompany, HIDDEN_ADMIN,
} from '@/lib/server/publicCompany'
import '@/components/investigate/investigate.css'
import './firma.css'

const PEOPLE_SHOWN = 6

// Rendered on first request and cached for a week: 2M firms cannot be built
// at deploy time. An upstream failure throws, so no empty page is cached.
export const revalidate = 604800

async function load(slug) {
  const cui = parseFirmSlug(slug)
  if (!cui) notFound()
  const company = await getPublicCompany(cui)
  if (!company) notFound()
  return company
}

export async function generateMetadata({ params }) {
  const company = await load(params.slug)
  const path = firmPath(company.cui, company.name)
  const latest = company.financials[0]
  // Some ONRC statuses are a whole registry mention ("Sechestru părți
  // sociale/acțiuni ..."), which would push the name out of the snippet.
  const status = company.status && company.status.length <= 25 ? `, ${company.status}` : ''
  const title = `${company.name}: CUI ${company.cui}${status}${latest?.turnover != null ? ', cifră de afaceri' : ''} | Paianjenul`
  const description = [
    `${company.name}, CUI ${company.cui}${company.county ? `, ${company.county}` : ''}.`,
    company.status && `Stare ONRC: ${company.status}.`,
    latest?.turnover != null && `Cifră de afaceri ${latest.year}: ${formatLei(latest.turnover)}.`,
    company.administrators.length > 0 && 'Administratori, bilanțuri și firme din aceeași activitate.',
  ].filter(Boolean).join(' ')
  const indexable = isIndexable(company)
  return {
    title,
    description,
    alternates: { canonical: path },
    openGraph: { url: path, title, description, type: 'website' },
    robots: { index: indexable, follow: indexable },
  }
}

// KPI tiles and chart labels use the short form /investigate shows
// (12,4 mil.); the table keeps the full lei amounts.
const nf = new Intl.NumberFormat('ro-RO')
function short(v) {
  if (v == null) return '-'
  const a = Math.abs(v)
  const f = (n) => n.toLocaleString('ro-RO', { maximumFractionDigits: 1, minimumFractionDigits: Math.abs(n) < 100 ? 1 : 0 })
  if (a >= 1e9) return `${f(v / 1e9)} mld.`
  if (a >= 1e6) return `${f(v / 1e6)} mil.`
  if (a >= 1e3) return `${f(v / 1e3)} mii`
  return nf.format(v)
}

function initials(name) {
  return (name || '').split(/[\s-]+/).filter(Boolean).slice(0, 2).map(w => w[0]).join('').toUpperCase()
}

function Delta({ cur, prev, abs }) {
  if (cur == null || prev == null || prev === 0) return <span className="d">&nbsp;</span>
  if (abs) {
    const d = cur - prev
    return <span className={`d ${d >= 0 ? 'up' : 'down'}`}>{d >= 0 ? '▲' : '▼'} {nf.format(Math.abs(d))} vs anul anterior</span>
  }
  const pct = ((cur - prev) / Math.abs(prev)) * 100
  return <span className={`d ${pct >= 0 ? 'up' : 'down'}`}>{pct >= 0 ? '▲' : '▼'} {Math.abs(pct).toLocaleString('ro-RO', { maximumFractionDigits: 1 })}% vs anul anterior</span>
}

function Fact({ label, children }) {
  if (!children) return null
  return (
    <div>
      <dt className="inv-kicker">{label}</dt>
      <dd>{children}</dd>
    </div>
  )
}

function StatusBadge({ company }) {
  return (
    <span className={`inv-pill ${isActive(company) ? 'ok' : 'warn'}`}>
      <i aria-hidden="true" />{company.status || 'Stare necunoscută'}
    </span>
  )
}

// A static first ring, as on the /investigate card: the firm in the middle,
// its administrators around it. Opens the live network.
function NetworkPreview({ company, href }) {
  const shown = adminRows(company).slice(0, 8)
  const pts = shown.map((a, i) => {
    const ang = (-Math.PI / 2) + (2 * Math.PI * i) / Math.max(shown.length, 1)
    return { a, x: 150 + 108 * Math.cos(ang), y: 95 + 66 * Math.sin(ang) }
  })
  const name = company.name.length > 20 ? `${company.name.slice(0, 19)}…` : company.name
  return (
    <a href={href} className="fm-net" aria-label="Deschide rețeaua firmei" data-track="firma-retea-preview" data-track-cui={company.cui}>
      <svg viewBox="0 0 300 190" width="100%" height="100%" aria-hidden="true">
        {pts.map((p, i) => <line key={i} x1="150" y1="95" x2={p.x} y2={p.y} stroke="var(--lp-accent)" strokeWidth="1.2" opacity=".7" />)}
        {pts.map((p, i) => (
          <g key={`n${i}`}>
            <circle cx={p.x} cy={p.y} r="11" fill="var(--lp-seg)" stroke="var(--lp-line-3)" />
            <text x={p.x} y={p.y + 3} textAnchor="middle" fontSize="8" fontFamily="Geist Mono, monospace" fill="var(--lp-text)">{p.a.name === HIDDEN_ADMIN ? '' : initials(p.a.name)}</text>
          </g>
        ))}
        <rect x="100" y="81" width="100" height="28" rx="2" fill="var(--lp-note)" stroke="var(--lp-accent)" strokeWidth="1.5" />
        <text x="150" y="99" textAnchor="middle" fontSize="8.5" fontWeight="700" fill="#15171a">{name}</text>
      </svg>
    </a>
  )
}

export default async function FirmaPage({ params }) {
  const company = await load(params.slug)
  const path = firmPath(company.cui, company.name)
  if (`/firma/${params.slug}` !== path) permanentRedirect(path)

  const address = visibleAddress(company)
  const qa = faq(company)
  const asOf = dataAsOf(company)
  const [latest, prev] = company.financials
  const chart = [...company.financials].reverse()
  const chartMax = Math.max(1, ...chart.map(f => Math.abs(f.turnover || 0))) * 1.12
  const cols = { gridTemplateColumns: `repeat(${chart.length}, minmax(0, 1fr))` }
  const people = company.administrators.length
  // A bare ?cui= opens the company card in the tool, the same firm again;
  // view=network opens the graph.
  const networkHref = `/investigate?cui=${company.cui}&view=network`
  // Umami counts these clicks (ClickEvents); the CUI says which firm page sent them.
  const click = name => ({ 'data-track': name, 'data-track-cui': company.cui })

  // The narrow stack shows the first people, as the tool does (PEOPLE_SHOWN in
  // components/investigate/company-card.js), so it ends near the wide one.
  const personRows = adminRows(company)
  const personRow = a => (
    <li key={a.key}>
      <span className="nm">
        {!a.hidden && <span className="inv-ini" aria-hidden="true">{initials(a.name)}</span>}{a.name}
        {a.locked && <a href="/pro" className="lp-link-accent inline-flex shrink-0 items-center gap-1 text-xs" title={LOCKED_HINT} {...click('firma-pro')}><Lock size={13} aria-hidden="true" /><span className="sr-only">{LOCKED_HINT}</span>Pro</a>}
      </span>
      <span className="role">{a.role}</span>
    </li>
  )

  // Closes the right stack under the people; with nobody to draw it has no
  // preview and goes under the balance sheet instead.
  const netCard = (
    <section className="lp-glass inv-card inv-netprev fm-netcard">
      <div className="inv-sec-h">
        <span className="fm-sec-t">Rețeaua firmei</span>
        <span className="inv-hint">{people} {people === 1 ? 'persoană' : 'persoane'} în primul cerc</span>
      </div>
      {people > 0 && <NetworkPreview company={company} href={networkHref} />}
      <div className="fm-net-cta">
        <a href={networkHref} className="lp-btn inv-btn w-full" {...click('firma-retea-buton')}>Vezi rețeaua <span aria-hidden="true">→</span></a>
      </div>
    </section>
  )

  return (
    <SitePage tag="FIRMĂ">
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(structuredData(company)) }} />
      <ClickEvents />
      <div className="inv fm">
        <nav className="fm-crumbs" aria-label="Breadcrumb">
          <a href="/">Acasă</a><span className="sep">/</span><span>{company.county || 'România'}</span>
        </nav>

        <header className="lp-glass inv-card inv-id">
          <div className="inv-id-top"><span>Dosar nr. {company.cui}</span><span>Surse: ONRC, ANAF</span></div>
          <div className="inv-id-main">
            <div className="l">
              <div className="flex flex-wrap items-center gap-2.5">
                <StatusBadge company={company} />
                {company.caen?.code && <span className="caen">CAEN {company.caen.code}</span>}
              </div>
              <h1>{company.name}</h1>
              <div className="fm-sub">
                <span>CUI {company.cui}</span>
                {company.reg && <span>{company.reg}</span>}
              </div>
            </div>
            <div className="inv-actions">
              <a href={networkHref} className="lp-btn inv-btn" {...click('firma-retea-sus')}>Vezi rețeaua firmei <span aria-hidden="true">→</span></a>
            </div>
          </div>
        </header>

        {/* The figures and the ROLSync promo share the first screen. */}
        <div className="inv-top">
          {latest && (
            <section className="inv-kpis fm-kpis" aria-label="Indicatori">
              <div className="lp-glass inv-card inv-kpi"><span className="inv-kicker">Cifră de afaceri {latest.year}</span><span className="v">{short(latest.turnover)}</span><Delta cur={latest.turnover} prev={prev?.turnover} /></div>
              <div className="lp-glass inv-card inv-kpi"><span className="inv-kicker">Rezultat net {latest.year}</span><span className={`v ${latest.netResult < 0 ? 'neg' : ''}`}>{short(latest.netResult)}</span><Delta cur={latest.netResult} prev={prev?.netResult} /></div>
              <div className="lp-glass inv-card inv-kpi"><span className="inv-kicker">Angajați {latest.year}</span><span className="v">{latest.employees == null ? '-' : nf.format(latest.employees)}</span><Delta cur={latest.employees} prev={prev?.employees} abs /></div>
              <div className="lp-glass inv-card inv-kpi"><span className="inv-kicker">Persoane în conducere</span><span className="v">{people}</span><span className="d">din registrul ONRC</span></div>
            </section>
          )}
          <RolsyncPromo source="firma" cui={company.cui} />
        </div>

        {/* Two stacks (.inv-two, investigate.css): a missing card lets the one
            under it move up, and an empty stack gives the other the full width. */}
        <div className="inv-two fm-cols">
          <div className="inv-col">
            <section className="lp-glass inv-card fm-id">
              <div className="inv-sec-h"><h2>Date de identificare</h2></div>
              <dl className="fm-dl">
                <Fact label="Denumire">{company.name}</Fact>
                <Fact label="CUI">{String(company.cui)}</Fact>
                <Fact label="Nr. Reg. Com.">{company.reg}</Fact>
                <Fact label="Stare (ONRC)">{company.status}</Fact>
                <Fact label="Formă juridică">{company.legalForm}</Fact>
                <Fact label="Data înregistrării">{company.registrationDate}</Fact>
                <Fact label={isSoleTrader(company) ? 'Județ' : 'Sediu social'}>{address}</Fact>
                <Fact label="Activitate principală">{company.caen && `${company.caen.code}${company.caen.label ? `, ${company.caen.label}` : ''}`}</Fact>
              </dl>
            </section>

            <section className="lp-glass inv-card fm-fin">
              <div className="inv-sec-h"><h2>Bilanț (ANAF)</h2></div>
              {company.financials.length > 0 ? (
                <>
                  {chart.length > 1 && (
                    <div className="fm-chart" aria-hidden="true">
                      <div className="inv-chart" style={cols}>
                        {chart.map((f, i) => (
                          <div key={f.year} className={`inv-bar ${i === chart.length - 1 ? 'hi' : ''}`}>
                            <span className="lb">{short(f.turnover)}</span>
                            <div className={`b ${f.turnover < 0 ? 'neg' : ''}`} style={{ height: `${((Math.abs(f.turnover || 0) / chartMax) * 100).toFixed(1)}%` }} />
                          </div>
                        ))}
                      </div>
                      <div className="inv-years" style={cols}>
                        {chart.map(f => <span key={f.year}>{f.year}</span>)}
                      </div>
                    </div>
                  )}
                  <div className="fm-table-wrap">
                    <table className="fm-table">
                      <thead>
                        <tr className="inv-kicker">
                          <th>An</th>
                          <th>Cifră de afaceri</th>
                          <th>Rezultat net</th>
                          <th>Angajați</th>
                        </tr>
                      </thead>
                      <tbody>
                        {company.financials.map(f => (
                          <tr key={f.year}>
                            <td className="yr">{f.year}</td>
                            <td>{formatLei(f.turnover) ?? '-'}</td>
                            <td className={f.netResult < 0 ? 'neg' : ''}>{formatLei(f.netResult) ?? '-'}</td>
                            <td>{f.employees ?? '-'}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </>
              ) : (
                <p className="fm-empty">Nu există bilanțuri publicate la ANAF pentru această firmă.</p>
              )}
            </section>
            {people === 0 && netCard}
            <WhenPromoOff>
              {company.similar.length > 0 && (
                <section className="lp-glass inv-card fm-sim">
                  <div className="inv-sec-h">
                    <h2>Firme active cu aceeași activitate{company.county ? ` în ${company.county}` : ''}</h2>
                  </div>
                  <ul className="fm-similar">
                    {company.similar.map(s => (
                      <li key={s.cui}>
                        <a href={firmPath(s.cui, s.name)} className="lp-link-accent" {...click('firma-similara')}>{s.name}</a>
                      </li>
                    ))}
                  </ul>
                </section>
              )}
            </WhenPromoOff>
          </div>
          <div className="inv-col">
            {people > 0 && (
              <section className="lp-glass inv-card fm-admins">
                <div className="inv-sec-h"><h2>Administratori și reprezentanți</h2></div>
                <ul className="fm-people">{personRows.slice(0, PEOPLE_SHOWN).map(personRow)}</ul>
                {/* The rest stays in the page for search engines. Opened, it
                    continues the list and the toggle closes it again, as in
                    the tool; firma.css shows the label for each state. */}
                {personRows.length > PEOPLE_SHOWN && (
                  <details className="fm-more">
                    <summary className="inv-foot">
                      <span className="inv-hint"><span className="fm-shut">{PEOPLE_SHOWN}</span><span className="fm-open">{personRows.length}</span> din {personRows.length} afișați</span>
                      <span className="lp-btn-outline inv-btn sm"><span className="fm-shut">Arată toți cei {personRows.length}</span><span className="fm-open">Arată mai puțini</span></span>
                    </summary>
                    <ul className="fm-people">{personRows.slice(PEOPLE_SHOWN).map(personRow)}</ul>
                  </details>
                )}
              </section>
            )}

            {people > 0 && netCard}
          </div>
        </div>

        <section className="lp-glass inv-card">
          <div className="inv-sec-h"><h2>Întrebări frecvente despre {company.name}</h2></div>
          <div className="fm-faq">
            {qa.map(([q, a]) => (
              <div key={q}>
                <h3>{q}</h3>
                <p>{a}</p>
              </div>
            ))}
          </div>
        </section>

        <footer className="fm-foot">
          <p>
            Sursa: Oficiul Național al Registrului Comerțului (<a href={SOURCES.onrc}>data.gov.ro</a>, licență{' '}
            <a href={SOURCES.licence} rel="license">CC BY 4.0</a>) și Ministerul Finanțelor (<a href={SOURCES.financials}>situații financiare</a>,{' '}
            <a href={SOURCES.licence} rel="license">CC BY 4.0</a>); date prelucrate de paianjenul.ro.
          </p>
          {asOf && <p>Date la zi la {asOf}.</p>}
          <p>
            Ce date despre persoane arătăm și de ce: <a href={PUBLIC_DATA_URL}>datele publice despre persoane</a>.
          </p>
          <p><a href={SITE + path} className="url">{SITE + path}</a></p>
        </footer>
      </div>
    </SitePage>
  )
}
