'use client'

import { useState, useMemo, useEffect } from 'react'
import { Loader2, CheckCircle2, Shield, MapPin, Banknote } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Separator } from '@/components/ui/separator'
import { TILE_PX, GEOCODE_ATTRIBUTION, GEOCODE_LINK, hqTileTarget, hqTileUrl, formatCoords, imagerySource, zoomFor } from '@/lib/hq-satellite'
import { anafFetch, fetchFinancialYears, useProStatus } from '@/lib/investigate-client'
import { sleepWait } from '@/lib/past-limit'
import ProGate from './pro-gate'

const formatViesTime = (iso) => {
  const d = new Date(iso)
  if (isNaN(d)) return null
  const hm = d.toLocaleTimeString('ro-RO', { hour: '2-digit', minute: '2-digit' })
  const today = new Date()
  const sameDay = d.toDateString() === today.toDateString()
  return sameDay ? `azi, ${hm}` : `${d.toLocaleDateString('ro-RO')}, ${hm}`
}

const VIES_PREVIEW = (
  <div className="p-2 rounded-lg bg-emerald-500/10 border border-emerald-500/30 space-y-1">
    <div className="flex items-center gap-1.5 text-[10px] font-semibold text-emerald-400">
      <CheckCircle2 size={11} className="shrink-0" /> Verificat în VIES (Comisia Europeană)
    </div>
    <div className="text-[10px] text-slate-300 leading-snug">DENUMIRE FIRMĂ SRL</div>
    <div className="text-[10px] text-slate-500 leading-snug">Str. Exemplu 1, Localitate</div>
  </div>
)

// Live VAT check against the European Commission's VIES register, Pro only.
// The caller fetches the answer only for Pro accounts; everyone else sees a
// static preview under the gate.
export function ViesBlock({ vies }) {
  const isPro = useProStatus()
  if (!isPro) {
    return (
      <ProGate isPro={false} title="Verificare live în VIES" text="Confirmă direct la Comisia Europeană, nu doar din registru." preview={VIES_PREVIEW} />
    )
  }
  if (!vies || vies.loading) {
    return (
      <div className="flex items-center gap-2 text-[10px] text-slate-500">
        <Loader2 size={11} className="animate-spin shrink-0" /> Verificare în VIES...
      </div>
    )
  }
  if (vies.error) {
    return (
      <div className="p-2 rounded-lg bg-slate-900/40 border border-slate-700 text-[10px] text-slate-500">
        VIES temporar indisponibil. Încercați mai târziu.
      </div>
    )
  }

  const checkedAt = formatViesTime(vies.checkedAt)
  return vies.isValid ? (
    <div className="p-2 rounded-lg bg-emerald-500/10 border border-emerald-500/30 space-y-1">
      <div className="flex items-center gap-1.5 text-[10px] font-semibold text-emerald-400">
        <CheckCircle2 size={11} className="shrink-0" /> Verificat în VIES (Comisia Europeană)
      </div>
      {vies.name && <div className="text-[10px] text-slate-300 leading-snug">{vies.name}</div>}
      {vies.address && <div className="text-[10px] text-slate-500 leading-snug">{vies.address}</div>}
      {checkedAt && <div className="text-[9px] font-mono text-slate-600">{checkedAt}</div>}
    </div>
  ) : (
    // isValid:false is the ordinary case for a company without an
    // intra-community VAT code, not a red flag, so the copy stays neutral.
    <div className="p-2 rounded-lg bg-slate-900/40 border border-slate-700 space-y-1">
      <div className="flex items-center gap-1.5 text-[10px] font-semibold text-slate-400">
        <Shield size={11} className="shrink-0" /> Fără cod TVA intracomunitar
      </div>
      <div className="text-[10px] text-slate-500 leading-snug">
        Nu apare în VIES. Firma poate fi plătitoare de TVA doar în România.
      </div>
      {checkedAt && <div className="text-[9px] font-mono text-slate-600">{checkedAt}</div>}
    </div>
  )
}

// Satellite view of the registered office, gated Pro. Esri meters imagery per
// tile, so a free account gets a drawn placeholder and causes no tile request.
// A Pro account with the company's CUI asks /api/geocode for the building; the
// registry's own coordinates are the town centre.
//
// The whole section, heading included, disappears when there is nothing
// honest to show: a county centroid is not a view of an office. With no Esri
// key the imagery comes from EOX Sentinel-2 2017. The licensing determination
// is docs/satellite-imagery-licensing.md.
const ARCGIS_API_KEY = process.env.NEXT_PUBLIC_ARCGIS_API_KEY || ''
const IMAGERY = imagerySource(ARCGIS_API_KEY)
const SAT_PLACEHOLDER = 'radial-gradient(140px 90px at 30% 40%, #2E3B2E 0%, #232D23 45%, #1C241C 100%)'

// Whether HqSatelliteSection would render anything, so a caller can skip the
// frame around it.
export function satelliteVisible({ lat, lng, geoPrecision, isPro }) {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return false
  return !!hqTileTarget({ lat, lng, geoPrecision, zoom: IMAGERY.zoom }) || (isPro && geoPrecision === 'county')
}

// The located office for a Pro account: undefined while asking, null when the
// route has no answer (the registry's town centre stands), else the route's
// data. Never asked for a free account, so the gate costs it nothing.
function useOfficeLocation(cui, ask) {
  const [answer, setAnswer] = useState({ cui: null, data: undefined })
  useEffect(() => {
    if (!ask || !cui) return
    let live = true
    anafFetch(`/api/geocode/${cui}`)
      .then(res => (res.ok ? res.json() : null))
      .then(body => { if (live) setAnswer({ cui, data: body?.success ? body.data : null }) })
      .catch(() => { if (live) setAnswer({ cui, data: null }) })
    return () => { live = false }
  }, [cui, ask])
  if (!ask || !cui) return null
  return answer.cui === cui ? answer.data : undefined
}

export function HqSatelliteSection({ cui, lat, lng, geoPrecision, locality, separator = true }) {
  const isPro = useProStatus()
  // A rejected key, an expired one, or a key whose referrer restriction does
  // not match this origin all end here, and a paying account should not be
  // left looking at a broken image icon.
  const [tileFailed, setTileFailed] = useState(false)
  const visible = satelliteVisible({ lat, lng, geoPrecision, isPro })
  const located = useOfficeLocation(cui, isPro && visible)
  const atStreet = located?.precision === 'street'
  const place = atStreet ? { lat: located.lat, lng: located.lng, geoPrecision: 'street' } : { lat, lng, geoPrecision }
  const zoom = zoomFor(IMAGERY, place.geoPrecision)
  const target = useMemo(() => hqTileTarget({ ...place, zoom }), [place.lat, place.lng, place.geoPrecision, zoom])
  const tileUrl = useMemo(
    () => hqTileUrl({ ...place, apiKey: ARCGIS_API_KEY, isPro, zoom }),
    [place.lat, place.lng, place.geoPrecision, isPro, zoom]
  )

  // With no tile the only thing worth saying is why, and the county centroid is
  // the one case we can explain, to the account that paid for the feature. A
  // free account is shown no gate for something that would stay empty after
  // paying either.
  if (!visible) return null

  const body = !isPro ? (
    <ProGate isPro={false} title="Vedere din satelit" text="Sediul social pe imagine satelitară, la adresa din registru când aceasta apare pe hartă."
      preview={<div className="h-44 rounded-lg border border-slate-700" style={{ background: SAT_PLACEHOLDER }} />} />
  ) : located === undefined ? (
    <div className="flex items-center gap-2 text-[10px] text-slate-500">
      <Loader2 size={11} className="animate-spin shrink-0" /> Se caută adresa sediului pe hartă...
    </div>
  ) : !target ? (
    <div className="p-2 rounded-lg bg-slate-900/40 border border-slate-700 text-[10px] text-slate-500 leading-snug">
      Registrul dă coordonate doar la nivel de județ pentru această firmă, deci nu există o vedere din satelit de arătat.
    </div>
  ) : tileFailed ? (
    <div className="p-2 rounded-lg bg-slate-900/40 border border-slate-700 text-[10px] text-slate-500 leading-snug">
      Imaginea din satelit nu s-a putut încărca acum. Restul fișei nu este afectat.
    </div>
  ) : (
    <div className="space-y-1">
      <div className="relative aspect-square rounded-lg overflow-hidden border border-slate-700">
        <img
          src={tileUrl}
          onError={() => setTileFailed(true)}
          alt={`Vedere din satelit, ${atStreet ? located.address : locality || 'sediul social'}`}
          width={TILE_PX}
          height={TILE_PX}
          loading="lazy"
          // A referrer-restricted Esri key is checked against this origin, so
          // the request has to carry it.
          referrerPolicy="strict-origin-when-cross-origin"
          className="absolute inset-0 w-full h-full object-cover"
        />
        <MapPin
          size={22}
          className="absolute text-red-400 drop-shadow-[0_3px_6px_rgba(0,0,0,0.6)]"
          style={{ left: `${target.leftPct}%`, top: `${target.topPct}%`, transform: 'translate(-50%,-100%)' }}
        />
        <span className="absolute left-2 bottom-2 rounded px-1.5 py-0.5 bg-slate-950/60 font-mono text-[9px] text-slate-200">
          {formatCoords(place.lat, place.lng, atStreet ? 4 : 3)}{locality ? ` · ${locality}` : ''}
        </span>
      </div>
      <div className="text-[9.5px] text-slate-500 leading-snug">
        {atStreet
          ? `Adresa sediului social din registru, găsită pe hartă: ${located.address}.`
          : 'Centrul localității, nu adresa exactă: registrul dă coordonatele la nivel de localitate.'}
      </div>
      <div className="text-[9px] text-slate-600 leading-snug">
        Imagini: <a href={IMAGERY.link} target="_blank" rel="noopener noreferrer" className="underline underline-offset-2 hover:text-slate-400">{IMAGERY.attribution}</a>
        {atStreet && (
          <> · Localizare: <a href={GEOCODE_LINK} target="_blank" rel="noopener noreferrer" className="underline underline-offset-2 hover:text-slate-400">{GEOCODE_ATTRIBUTION}</a></>
        )}
      </div>
    </div>
  )

  return (
    <>
      {separator && <Separator className="bg-[var(--hair)]" />}
      <div>
        <h4 className="text-[9.5px] font-mono font-medium text-slate-500 uppercase tracking-[0.15em] mb-2">
          Sediul social · satelit
          <span className="ml-1.5 font-mono text-[8px] font-semibold tracking-[0.08em] border border-gold-soft text-gold rounded px-1 py-0.5">PRO</span>
        </h4>
        {body}
      </div>
    </>
  )
}

// Estimated profit under administration: the net result (ANAF I18 profit
// minus I19 loss) of every filed year, summed across the person's companies
// and charted per year. The free ONRC dumps carry only legal
// representatives, no share percentages and no mandate dates, so this is
// company profit under administration, never personal income, and it counts
// years from before the person was appointed; the copy says both. Gated Pro.
const PROFIT_SCAN_CAP = 20
const shortLei = (v) => {
  const a = Math.abs(v)
  const f = (n) => n.toLocaleString('ro-RO', { maximumFractionDigits: 1 })
  if (a >= 1e9) return `${f(v / 1e9)} mld.`
  if (a >= 1e6) return `${f(v / 1e6)} mil.`
  if (a >= 1e3) return `${f(v / 1e3)} mii`
  return Math.round(v).toLocaleString('ro-RO')
}

function ProfitYearsChart({ byYear }) {
  if (byYear.length === 0) return null
  const max = Math.max(1, ...byYear.map(y => Math.abs(y.net))) * 1.12
  const cols = { gridTemplateColumns: `repeat(${byYear.length}, minmax(0, 1fr))` }
  return (
    <div>
      <div className="inv-chart sm" style={cols}>
        {byYear.map((y, i) => (
          <div key={y.year} className={`inv-bar ${i === byYear.length - 1 ? 'hi' : ''}`} title={`${y.year}: ${Math.round(y.net).toLocaleString('ro-RO')} lei`}>
            <span className="lb">{shortLei(y.net)}</span>
            <div className={`b ${y.net < 0 ? 'neg' : ''}`} style={{ height: `${((Math.abs(y.net) / max) * 100).toFixed(1)}%` }} />
          </div>
        ))}
      </div>
      <div className="inv-years" style={cols}>{byYear.map(y => <span key={y.year}>{y.year}</span>)}</div>
    </div>
  )
}

export function AdminProfitBlock({ companies, heading = true }) {
  const isPro = useProStatus()
  const [rows, setRows] = useState(null)
  const [loading, setLoading] = useState(false)

  if (!companies || companies.length === 0) return null

  const compute = async () => {
    setLoading(true)
    const out = []
    for (const c of companies.slice(0, PROFIT_SCAN_CAP)) {
      try {
        const years = (await fetchFinancialYears(c.cui, sleepWait())).map(y => ({ year: y.year, net: y.profit - y.loss }))
        out.push({ cui: c.cui, name: c.name, years })
      } catch {
        // A failed read is unknown, not "fără bilanț", and the total says it misses the firm.
        out.push({ cui: c.cui, name: c.name, years: [], failed: true })
      }
      // Small stagger so a 20-company person stays polite to the upstream.
      await new Promise(r => setTimeout(r, 150))
    }
    setRows(out)
    setLoading(false)
  }

  const fmt = (n) => `${Math.round(n).toLocaleString('ro-RO')} lei`
  const totals = new Map()
  for (const r of rows || []) for (const y of r.years) totals.set(y.year, (totals.get(y.year) || 0) + y.net)
  const byYear = [...totals].map(([year, net]) => ({ year, net })).sort((a, b) => a.year - b.year)
  const total = byYear.reduce((s, y) => s + y.net, 0)
  const span = byYear.length ? (byYear.length > 1 ? `${byYear[0].year}-${byYear[byYear.length - 1].year}` : `${byYear[0].year}`) : ''
  const sumOf = (r) => r.years.reduce((s, y) => s + y.net, 0)
  const unread = (rows || []).filter(r => r.failed).length

  const preview = (
    <div className="space-y-1">
      <div className="p-2 rounded-lg bg-gold-dim border border-gold-soft flex items-baseline justify-between">
        <span className="text-[10px] font-semibold text-gold">Profit net cumulat 2020-2024</span>
        <span className="text-[12px] font-mono font-bold text-gold">1.234.567 lei</span>
      </div>
      {companies.slice(0, 2).map((c, i) => (
        <div key={i} className="flex items-center gap-2 p-1.5 rounded bg-slate-900/40 text-[10px]">
          <div className="flex-1 min-w-0 text-slate-300 line-clamp-1">{c.name}</div>
          <span className="font-mono shrink-0 text-slate-200">123.456 lei</span>
        </div>
      ))}
    </div>
  )

  const body = isPro ? (
    <div className="space-y-1.5">
      {!rows && (
        <Button size="sm" variant="outline" className="w-full h-8 text-xs border-slate-700 hover-border-gold"
          onClick={compute} disabled={loading}>
          {loading ? <><Loader2 size={12} className="mr-1.5 animate-spin" /> Calculare...</>
            : <><Banknote size={13} className="mr-1.5 text-gold" /> Calculează profit administrat</>}
        </Button>
      )}
      {rows && (
        <>
          <div className="p-2 rounded-lg bg-gold-dim border border-gold-soft flex items-baseline justify-between">
            <span className="text-[10px] font-semibold text-gold">Profit net cumulat {span}</span>
            <span className={`text-[12px] font-mono font-bold ${total < 0 ? 'text-red-400' : 'text-gold'}`}>{fmt(total)}</span>
          </div>
          {unread > 0 && <p className="text-[10px] text-slate-500">{unread === 1 ? 'O firmă nu a putut fi citită acum și nu e inclusă în total.' : `${unread} firme nu au putut fi citite acum și nu sunt incluse în total.`}</p>}
          <ProfitYearsChart byYear={byYear} />
          <div className="space-y-1">
            {rows.map((r, i) => (
              <div key={i} className="flex items-center gap-2 p-1.5 rounded bg-slate-900/40 text-[10px]">
                <div className="flex-1 min-w-0 text-slate-300 line-clamp-1">{r.name}</div>
                {r.failed
                  ? <span className="text-slate-600 shrink-0">necitit acum</span>
                  : r.years.length === 0
                  ? <span className="text-slate-600 shrink-0">fără bilanț</span>
                  : <span className={`font-mono shrink-0 ${sumOf(r) < 0 ? 'text-red-400' : 'text-slate-200'}`}>{fmt(sumOf(r))} ({r.years.length > 1 ? `${r.years[0].year}-${r.years[r.years.length - 1].year}` : r.years[0].year})</span>}
              </div>
            ))}
          </div>
          {companies.length > PROFIT_SCAN_CAP && (
            <div className="text-[9px] text-slate-500">Primele {PROFIT_SCAN_CAP} firme din {companies.length}.</div>
          )}
        </>
      )}
      <div className="text-[9px] text-slate-500 leading-snug">
        Estimare: suma profitului net din toate bilanțurile ANAF depuse de firmele unde persoana e administrator,
        inclusiv anii dinainte de numire (registrul nu dă data numirii). Cotele de participare nu apar în datele
        publice gratuite, deci NU e venitul personal.
      </div>
    </div>
  ) : (
    <ProGate isPro={false} title="Profit administrat (est.)" text="Profitul net al firmelor administrate, pe fiecare an cu bilanț ANAF, cu grafic." preview={preview} />
  )

  return (
    <div>
      {heading && <h4 className="text-[9.5px] font-mono font-medium text-slate-500 uppercase tracking-[0.15em] mb-2">Profit administrat (est.)</h4>}
      {body}
    </div>
  )
}
