'use client'

import { useState, useEffect, useCallback } from 'react'
import { Download, Loader2, ChevronDown, Lock, SlidersHorizontal, ListOrdered } from 'lucide-react'
import { openAccountDialog } from '@/components/account'
import { anafFetch, proHeaders, track, formatNumber } from '@/lib/investigate-client'
import ProGate from './pro-gate'

const EXPLORE_YEARS = [2025, 2024, 2023, 2022, 2021, 2020]
const EXPLORE_SORTS = [
  ['turnover', 'Cifră de afaceri'], ['employees', 'Angajați'],
  ['profit', 'Profit net'], ['name', 'Nume'],
]
const EXPLORE_CAEN_PRESETS = [
  ['62', 'IT'], ['41', 'Construcții'], ['47', 'Retail'], ['46', 'En-gros'],
  ['49', 'Transport'], ['56', 'HoReCa'], ['68', 'Imobiliare'], ['86', 'Sănătate'],
]
const EXPLORE_PAGE = 20

const upgrade = () => openAccountDialog('upgrade')

// Explorare avansată (the old /explore filters), inline on the empty screen
// (owner, 2026-10-08). Filters and further pages are Pro; the server answers
// 402 for them. Nothing is fetched until the visitor asks: the home screen
// must not cost an API call and an analytics event per visit.
export default function AdvancedSearch({ isPro, onOpenCompany }) {
  const [counties, setCounties] = useState([])
  const [county, setCounty] = useState('')
  const [year, setYear] = useState(2025)
  const [caen, setCaen] = useState('')
  const [minTurnover, setMinTurnover] = useState('')
  const [maxTurnover, setMaxTurnover] = useState('')
  const [minEmployees, setMinEmployees] = useState('')
  const [maxEmployees, setMaxEmployees] = useState('')
  const [sort, setSort] = useState('turnover')
  const [rows, setRows] = useState(null)
  const [hasMore, setHasMore] = useState(false)
  const [loading, setLoading] = useState(false)
  const [loadingMore, setLoadingMore] = useState(false)
  const [error, setError] = useState(null)
  const [locked, setLocked] = useState(false)
  // The filters the shown table came from, so the file matches the table even
  // after the form is edited without pressing "Aplică filtrele".
  const [applied, setApplied] = useState(null)
  const [exporting, setExporting] = useState(false)
  const [exportMsg, setExportMsg] = useState(null)

  useEffect(() => {
    if (!isPro || counties.length) return
    anafFetch('/api/anaf/stats/counties').then(r => r.json())
      .then(d => { if (d?.success) setCounties(d.data || []) }).catch(() => {})
  }, [isPro, counties.length])

  const filterParams = useCallback((filtered) => {
    const p = new URLSearchParams({ year: String(year), sort: filtered ? sort : 'turnover' })
    if (filtered) {
      if (county) p.set('county', county)
      if (/^\d{1,4}$/.test(caen.trim())) p.set('caen', caen.trim())
      if (/^\d+$/.test(minTurnover)) p.set('minTurnover', minTurnover)
      if (/^\d+$/.test(maxTurnover)) p.set('maxTurnover', maxTurnover)
      if (/^\d+$/.test(minEmployees)) p.set('minEmployees', minEmployees)
      if (/^\d+$/.test(maxEmployees)) p.set('maxEmployees', maxEmployees)
    }
    return p
  }, [county, year, caen, minTurnover, maxTurnover, minEmployees, maxEmployees, sort])

  const buildQuery = useCallback((offset, filtered) => {
    const p = filterParams(filtered)
    p.set('limit', String(EXPLORE_PAGE))
    if (offset) p.set('offset', String(offset))
    return `/api/anaf/search/advanced?${p.toString()}`
  }, [filterParams])

  // `filtered` false is the free first page: the top firms in the country,
  // which the server serves without Pro.
  const run = useCallback((filtered) => {
    setLoading(true)
    setError(null)
    setLocked(false)
    setExportMsg(null)
    const query = filterParams(filtered).toString()
    track(filtered
      ? { type: 'search_advanced', county, caen: caen.trim(), year: String(year), sort, minTurnover, maxTurnover, minEmployees, maxEmployees }
      : { type: 'search_advanced', year: String(year), sort: 'turnover' })
    anafFetch(buildQuery(0, filtered)).then(r => r.json().then(d => ({ status: r.status, d })))
      .then(({ status, d }) => {
        if (status === 402) { setLocked(true); setRows([]); setHasMore(false); return }
        if (d?.success === false) throw new Error(d.error || 'upstream refused')
        setRows(d?.data?.rows || [])
        setHasMore(Boolean(d?.data?.hasMore))
        setApplied(query)
      })
      .catch(() => setError('Indexul nu răspunde acum.'))
      .finally(() => setLoading(false))
  }, [buildQuery, filterParams, county, caen, year, sort, minTurnover, maxTurnover, minEmployees, maxEmployees])

  const loadMore = useCallback(() => {
    if (!isPro) { upgrade(); return }
    setLoadingMore(true)
    anafFetch(buildQuery(rows.length, true)).then(r => r.json())
      .then(d => {
        if (d?.success === false) throw new Error()
        setRows(prev => [...prev, ...(d?.data?.rows || [])])
        setHasMore(Boolean(d?.data?.hasMore))
      })
      .catch(() => {})
      .finally(() => setLoadingMore(false))
  }, [buildQuery, rows, isPro])

  // The server pages the whole filtered result into the file, so the export is
  // not limited to the rows loaded here. A switched-off export answers 200
  // with JSON, so only a spreadsheet body is saved as a file.
  const exportXlsx = useCallback(async () => {
    if (!isPro) { upgrade(); return }
    setExporting(true)
    setExportMsg(null)
    try {
      const res = await fetch(`/api/export/explore?${applied || ''}`, { headers: proHeaders() })
      if (res.ok && (res.headers.get('content-type') || '').includes('spreadsheetml')) {
        const url = URL.createObjectURL(await res.blob())
        const a = document.createElement('a')
        a.href = url
        a.download = /filename="([^"]+)"/.exec(res.headers.get('content-disposition') || '')?.[1] || `firme-${year}.xlsx`
        a.click()
        URL.revokeObjectURL(url)
        const shown = Number(res.headers.get('x-export-rows')).toLocaleString('ro-RO')
        if (res.headers.get('x-export-budget') === '1') {
          setExportMsg({ text: `Fișierul are primele ${shown} de firme: atât mai era din firmele incluse luna aceasta în exporturi. Limita se reface pe 1 ale lunii.` })
        } else if (res.headers.get('x-export-capped') === '1') {
          setExportMsg({ text: `Fișierul are primele ${shown} de firme. Restrânge filtrele pentru restul.` })
        }
        return
      }
      const d = await res.json().catch(() => null)
      if (res.status === 402) {
        setExportMsg({ bad: true, text: 'Exportul Excel este inclus în Pro.' })
        upgrade()
      } else if (d?.disabled) {
        setExportMsg({ bad: true, text: 'Exportul Excel este oprit temporar.' })
      } else {
        setExportMsg({ bad: true, text: d?.error || 'Exportul nu a reușit. Încearcă din nou.' })
      }
    } catch {
      setExportMsg({ bad: true, text: 'Exportul nu a reușit. Încearcă din nou.' })
    } finally {
      setExporting(false)
    }
  }, [applied, year, isPro])

  const reset = () => { setCounty(''); setCaen(''); setMinTurnover(''); setMaxTurnover(''); setMinEmployees(''); setMaxEmployees(''); setSort('turnover'); setYear(2025) }

  const form = (live) => (
    <div className="flex flex-col gap-3">
      <div className="inv-adv-grid">
        <label className="inv-field"><span>Județ</span>
          <select value={live ? county : ''} onChange={e => setCounty(e.target.value)} disabled={!live}>
            <option value="">Toate județele</option>
            {counties.map(c => <option key={c.county} value={c.county}>{c.county} ({formatNumber(c.total)})</option>)}
          </select>
        </label>
        <label className="inv-field"><span>CAEN</span>
          <input value={live ? caen : ''} onChange={e => setCaen(e.target.value)} placeholder="ex. 62" inputMode="numeric" disabled={!live} />
        </label>
        <label className="inv-field"><span>An bilanț</span>
          <select value={live ? year : 2025} onChange={e => setYear(Number(e.target.value))} disabled={!live}>
            {EXPLORE_YEARS.map(y => <option key={y} value={y}>{y}</option>)}
          </select>
        </label>
        <label className="inv-field"><span>Sortare</span>
          <select value={live ? sort : 'turnover'} onChange={e => setSort(e.target.value)} disabled={!live}>
            {EXPLORE_SORTS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
          </select>
        </label>
        <label className="inv-field"><span>Cifră af. min</span>
          <input value={live ? minTurnover : ''} onChange={e => setMinTurnover(e.target.value.replace(/\D/g, ''))} placeholder="lei" inputMode="numeric" disabled={!live} />
        </label>
        <label className="inv-field"><span>Cifră af. max</span>
          <input value={live ? maxTurnover : ''} onChange={e => setMaxTurnover(e.target.value.replace(/\D/g, ''))} placeholder="lei" inputMode="numeric" disabled={!live} />
        </label>
        <label className="inv-field"><span>Angajați min</span>
          <input value={live ? minEmployees : ''} onChange={e => setMinEmployees(e.target.value.replace(/\D/g, ''))} placeholder="nr." inputMode="numeric" disabled={!live} />
        </label>
        <label className="inv-field"><span>Angajați max</span>
          <input value={live ? maxEmployees : ''} onChange={e => setMaxEmployees(e.target.value.replace(/\D/g, ''))} placeholder="nr." inputMode="numeric" disabled={!live} />
        </label>
      </div>
      <div className="inv-caen-presets">
        {EXPLORE_CAEN_PRESETS.map(([code, label]) => (
          <button key={code} type="button" aria-pressed={live && caen === code} disabled={!live}
            onClick={() => setCaen(caen === code ? '' : code)}>{label}</button>
        ))}
      </div>
      <div className="flex flex-wrap justify-end gap-2">
        <button type="button" className="lp-btn-outline inv-btn sm" onClick={reset} disabled={!live}>Resetează</button>
        <button type="button" className="lp-btn inv-btn sm" onClick={() => run(true)} disabled={!live || loading}>
          {loading ? <Loader2 size={13} className="animate-spin" /> : <SlidersHorizontal size={13} />} Aplică filtrele
        </button>
      </div>
    </div>
  )

  return (
    <section className="lp-glass inv-card inv-adv" id="explorare" aria-label="Explorare avansată">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <b style={{ color: 'var(--lp-heading)' }}>Explorare avansată {!isPro && <span className="inv-pro-tag">PRO</span>}</b>
        <span className="inv-hint">4,2 mil. firme · bilanțuri ANAF</span>
      </div>
      <ProGate isPro={isPro} title="Explorare avansată"
        text="Filtrează firmele după județ, CAEN, cifră de afaceri și angajați, de exemplu cifră mare cu puțini angajați. Export Excel inclus."
        preview={form(false)}>
        {form(true)}
      </ProGate>
      {!isPro && (
        <button type="button" className="lp-btn-outline inv-btn sm self-start" onClick={() => run(false)} disabled={loading}>
          {loading ? <Loader2 size={13} className="animate-spin" /> : <ListOrdered size={13} />} Top {EXPLORE_PAGE} firme din țară (gratuit)
        </button>
      )}
      {error && <p className="text-[12px]" style={{ color: 'var(--lp-bad)' }}>{error}</p>}
      {locked && (
        <p className="flex items-start gap-1.5 text-[12px]" style={{ color: 'var(--lp-muted)' }}>
          <Lock size={12} className="mt-0.5 shrink-0" /> Filtrele sunt în Pro. Fără filtre vezi primele {EXPLORE_PAGE} firme din țară.
        </p>
      )}
      {rows && rows.length > 0 && (
        <>
          <div className="flex items-center justify-between">
            <span className="inv-hint">{rows.length}{hasMore ? '+' : ''} firme · apasă pentru fișă</span>
            <button type="button" onClick={exportXlsx} disabled={exporting} title="Toate rezultatele filtrate, până la 3.000 de firme pe lună"
              className="inline-flex items-center gap-1 text-[12px]" style={{ color: 'var(--lp-muted)' }}>
              {exporting ? <Loader2 size={12} className="animate-spin" /> : <Download size={12} />}
              {exporting ? 'Se pregătește Excelul…' : 'Excel'} {!isPro && <span className="inv-pro-tag">PRO</span>}
            </button>
          </div>
          {exportMsg && <p className="text-[12px]" style={{ color: exportMsg.bad ? 'var(--lp-bad)' : 'var(--lp-muted)' }}>{exportMsg.text}</p>}
          <div className="inv-adv-rows">
            {rows.map(r => (
              <button key={r.cui} type="button" onClick={() => onOpenCompany(r.cui)}>
                <span className="min-w-0"><b>{r.name}</b><span className="inv-hint block">{r.county} · {r.employees ?? '-'} ang.{r.employees > 0 && r.turnover != null ? ` · ${formatNumber(Math.round(r.turnover / r.employees))} lei/ang.` : ''}</span></span>
                <span className="lp-mono text-[12px]" style={{ color: 'var(--lp-muted)' }}>{formatNumber(r.turnover)} lei</span>
              </button>
            ))}
          </div>
          {hasMore && (
            <button type="button" onClick={loadMore} disabled={loadingMore} className="lp-btn-outline inv-btn sm self-center">
              {loadingMore ? <Loader2 size={12} className="animate-spin" /> : <ChevronDown size={12} />}
              {isPro ? `Încă ${EXPLORE_PAGE}` : `Încă ${EXPLORE_PAGE} (Pro)`}
            </button>
          )}
        </>
      )}
      {rows && rows.length === 0 && !locked && !loading && <p className="inv-hint">Niciun rezultat</p>}
    </section>
  )
}
