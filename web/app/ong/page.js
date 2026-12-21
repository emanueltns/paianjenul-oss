'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { ChevronDown, Loader2, Search } from 'lucide-react'
import SitePage from '@/components/site/site-page'
import { PageHead } from '@/components/doc-page'
import { anafFetch } from '@/lib/investigate-client'

const PAGE = 25
const SORTS = [['income', 'Venituri'], ['name', 'Nume']]

const lei = n => (n == null ? '–' : `${Math.round(n).toLocaleString('ro-RO')} lei`)
const count = n => n.toLocaleString('ro-RO')
// The years table: every leu up to 10 million, millions above, so the five
// columns of the biggest NGO still fit a 390px phone.
const cell = n => (n == null ? '–' : n >= 1e7
  ? `${(n / 1e6).toLocaleString('ro-RO', { maximumFractionDigits: 1 })} mil.`
  : Math.round(n).toLocaleString('ro-RO'))

// The NGO list (task 910): its own page, never mixed into firm search
// (owner, 2026-10-25). Behind the `ngos` switch; switched off, the data
// server answers `disabled` and the page says so instead of listing.
export default function OngPage() {
  return (
    <SitePage tag="ONG-URI">
      <OngList />
    </SitePage>
  )
}

function OngList() {
  const [query, setQuery] = useState('')
  const [county, setCounty] = useState('')
  const [sort, setSort] = useState('income')
  const [counties, setCounties] = useState([])
  const [page, setPage] = useState(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState(false)
  const [disabled, setDisabled] = useState(false)
  const asked = useRef({ q: '', county: '', sort: 'income' })

  const load = useCallback(async (params, offset) => {
    setLoading(true)
    setError(false)
    const qs = new URLSearchParams({ limit: String(PAGE), offset: String(offset), sort: params.sort })
    if (params.q) qs.set('q', params.q)
    if (params.county) qs.set('county', params.county)
    try {
      const d = await anafFetch(`/api/anaf/ngos?${qs}`).then(r => r.json())
      if (d?.disabled) { setDisabled(true); return }
      if (!d?.success) throw new Error(d?.error || 'failed')
      setPage(prev => (offset && prev ? { ...d.data, items: [...prev.items, ...d.data.items] } : d.data))
    } catch {
      setError(true)
    } finally {
      setLoading(false)
    }
  }, [])

  const run = useCallback((next) => {
    asked.current = next
    const url = new URL(window.location.href)
    for (const [k, v] of [['q', next.q], ['judet', next.county]]) {
      if (v) url.searchParams.set(k, v); else url.searchParams.delete(k)
    }
    window.history.replaceState(null, '', url)
    load(next, 0)
  }, [load])

  useEffect(() => {
    const p = new URLSearchParams(window.location.search)
    const first = { q: (p.get('q') || '').trim(), county: p.get('judet') || '', sort: 'income' }
    setQuery(first.q)
    setCounty(first.county)
    run(first)
    anafFetch('/api/anaf/ngos/counties').then(r => r.json())
      .then(d => { if (d?.success) setCounties(d.data || []) }).catch(() => {})
  }, [run])

  if (disabled) {
    return (
      <>
        <PageHead kicker="ONG-uri" title="Asociații și fundații" />
        <p className="mt-8 text-[15px]" style={{ color: 'var(--lp-muted)' }}>Lista ONG-urilor este oprită momentan.</p>
      </>
    )
  }

  const submit = e => {
    e.preventDefault()
    run({ ...asked.current, q: query.trim() })
  }
  const where = asked.current.county || 'toată țara'

  return (
    <>
      <PageHead kicker="ONG-uri" title="Asociații și fundații">
        Asociațiile, fundațiile, federațiile și uniunile din registrul național, separat de firme.
        Pentru cele care au depus situații financiare vezi veniturile, cheltuielile și angajații.
      </PageHead>

      <form role="search" onSubmit={submit} className="ngo-bar mt-8">
        <input className="doc-input" value={query} onChange={e => setQuery(e.target.value)}
          placeholder="Nume sau CUI" aria-label="Caută un ONG după nume sau CUI" enterKeyHint="search" />
        <select className="doc-input" value={county} aria-label="Județ"
          onChange={e => { setCounty(e.target.value); run({ ...asked.current, county: e.target.value }) }}>
          <option value="">Toate județele</option>
          {counties.map(c => <option key={c.county} value={c.county}>{c.county} ({count(c.count)})</option>)}
        </select>
        <button type="submit" className="lp-btn doc-btn"><Search size={15} aria-hidden="true" /> Caută</button>
      </form>

      <div className="ngo-meta mt-4">
        <span className="lp-mono text-[12px]" style={{ color: 'var(--lp-dim)' }}>
          {page ? `${count(page.total)} ${page.total === 1 ? 'ONG' : 'ONG-uri'} · ${where}` : ' '}
        </span>
        <div className="flex gap-2" role="group" aria-label="Ordonează">
          {SORTS.map(([k, label]) => (
            <button key={k} type="button" className="doc-pill" aria-pressed={sort === k}
              onClick={() => { setSort(k); run({ ...asked.current, sort: k }) }}>{label}</button>
          ))}
        </div>
      </div>

      {error && (
        <p className="mt-8 text-[14px]" style={{ color: 'var(--lp-muted)' }}>Nu am putut încărca lista. Încearcă din nou peste câteva secunde.</p>
      )}
      {!page && loading && (
        <div className="mt-16 flex justify-center" style={{ color: 'var(--lp-dim)' }}><Loader2 className="animate-spin" /></div>
      )}
      {page && page.total === 0 && (
        <p className="cr-empty mt-6">
          Niciun ONG {asked.current.q ? `pentru „${asked.current.q}” ` : ''}în {where}. Am căutat în registrul
          național al ONG-urilor și printre cele care au depus situații financiare la ANAF.
        </p>
      )}
      {page && page.items.length > 0 && (
        <ul className="mt-4 space-y-3">
          {page.items.map((n, i) => <NgoRow key={`${n.cui || n.regNr || n.name}-${i}`} ngo={n} />)}
        </ul>
      )}
      {page && page.items.length < page.total && (
        <div className="mt-6 flex justify-center">
          <button type="button" className="doc-pill" disabled={loading}
            onClick={() => load(asked.current, page.items.length)}>
            {loading ? <Loader2 size={14} className="animate-spin" /> : null} Mai multe
          </button>
        </div>
      )}

      <p className="mt-10 text-[12.5px]" style={{ color: 'var(--lp-dim)' }}>
        Surse: registrul național al ONG-urilor (Ministerul Justiției), situațiile financiare ale
        ONG-urilor (Ministerul Finanțelor) și ANAF, toate publice. Cifrele sunt în lei, din ultimul an depus.
      </p>
    </>
  )
}

function NgoRow({ ngo }) {
  const [open, setOpen] = useState(false)
  const [detail, setDetail] = useState(null)

  const toggle = () => {
    setOpen(o => !o)
    if (!detail && ngo.cui) {
      anafFetch(`/api/anaf/ngos/${ngo.cui}`).then(r => r.json())
        .then(d => setDetail(d?.success ? d.data : { years: [] }))
        .catch(() => setDetail({ years: [] }))
    }
  }
  const place = [ngo.county, ngo.locality].filter(Boolean).join(' · ')

  return (
    <li className="lp-glass cr-card">
      <button type="button" className="ngo-row" aria-expanded={open} onClick={toggle}>
        <span className="min-w-0">
          <span className="ngo-name">{ngo.name}</span>
          <span className="ngo-tags">
            {ngo.kind && <span className="cr-badge">{ngo.kind}</span>}
            {ngo.state && <span className="cr-badge ngo-warn">{ngo.state}</span>}
            {ngo.inactive && <span className="cr-badge ngo-warn">inactiv ANAF</span>}
            {ngo.publicUtility && <span className="cr-badge">utilitate publică</span>}
          </span>
          {place && <span className="ngo-sub">{place}</span>}
        </span>
        <span className="ngo-amount">
          {ngo.income != null ? (
            <span className="ngo-figure">
              <b>{lei(ngo.income)}</b>
              <span>venituri {ngo.year}</span>
            </span>
          ) : <span className="ngo-figure ngo-none">fără situații depuse</span>}
          <ChevronDown size={16} aria-hidden="true" className={open ? 'rotate-180' : ''} />
        </span>
      </button>

      {open && (
        <div className="ngo-detail">
          <dl>
            {ngo.cui && <><dt>CUI</dt><dd>{ngo.cui}</dd></>}
            {ngo.regNr && <><dt>Nr. registru național</dt><dd>{ngo.regNr}</dd></>}
            {ngo.address && <><dt>Sediu</dt><dd>{ngo.address}</dd></>}
            {ngo.registeredOn && <><dt>Înregistrat la ANAF</dt><dd>{ngo.registeredOn}</dd></>}
            {ngo.vatPayer != null && <><dt>TVA</dt><dd>{ngo.vatPayer ? 'plătitor de TVA' : 'neplătitor de TVA'}</dd></>}
            {ngo.publicUtility && <><dt>Utilitate publică</dt><dd>{ngo.publicUtility}</dd></>}
            {ngo.purpose && <><dt>Scop</dt><dd>{ngo.purpose}</dd></>}
          </dl>
          {ngo.cui && !detail && <Loader2 size={16} className="mt-3 animate-spin" style={{ color: 'var(--lp-dim)' }} />}
          {detail?.years?.length > 0 && (
            <div className="ngo-years">
              <table>
                <thead>
                  <tr><th>An</th><th>Venituri</th><th>Cheltuieli</th><th>Rezultat</th><th>Angajați</th></tr>
                </thead>
                <tbody>
                  {detail.years.map(y => (
                    <tr key={y.year}>
                      <td>{y.year}</td>
                      <td>{cell(y.income)}</td>
                      <td>{cell(y.expenses)}</td>
                      <td>{y.deficit ? `−${cell(y.deficit)}` : cell(y.surplus)}</td>
                      <td>{y.staff ?? '–'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <p className="ngo-note">Sume în lei; mil. = milioane.</p>
            </div>
          )}
          {!ngo.cui && (
            <p className="ngo-note">Nu am găsit situații financiare depuse la ANAF pentru acest ONG.</p>
          )}
        </div>
      )}
    </li>
  )
}
