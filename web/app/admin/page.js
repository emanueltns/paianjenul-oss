'use client'

// Owner-only behaviour dashboard over /api/admin/stats. The server 404s
// without the right key, so this page renders nothing sensitive on its own;
// the key lives in localStorage after the first entry. Later: a public
// subset of these aggregates for paying users, served by a separate
// keyless endpoint (do not reuse this one).
import { useCallback, useEffect, useState } from 'react'

// key = what the server's ?range= expects; poll = refetch interval while
// this range is selected, so the page stays fresh without a manual reload.
const RANGE_CHOICES = [
  { key: 'live', label: 'Live', poll: 10000 },
  { key: 'today', label: 'Azi', poll: 30000 },
  { key: '7', label: '7z', poll: 60000 },
  { key: '30', label: '30z', poll: 60000 },
  { key: '90', label: '90z', poll: 60000 },
  { key: '365', label: '365z', poll: 60000 },
]
const RANGE_TILE_LABEL = { live: 'ultima oră', today: 'azi' }
const RANGE_CHART_TITLE = { live: 'Evenimente pe minut (ultima oră)', today: 'Evenimente pe oră (azi)' }

// Ranked one-measure list: identity in ink, magnitude as a single-hue bar.
function TopList({ title, rows, labelFn }) {
  const items = (rows || []).filter(r => r && r._id != null)
  const max = items.reduce((m, r) => Math.max(m, r.n), 0)
  return (
    <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-4">
      <h2 className="text-[11px] font-semibold uppercase tracking-wider text-slate-400 mb-3">{title}</h2>
      {items.length === 0 && <div className="text-xs text-slate-600">Nimic încă.</div>}
      <div className="space-y-1.5">
        {items.map(r => (
          <div key={String(r._id)} className="relative flex items-center justify-between gap-3 text-xs leading-6">
            <div className="absolute inset-y-0.5 left-0 rounded-r bg-amber-500/15" style={{ width: `${max ? (r.n / max) * 100 : 0}%` }} />
            <span className="relative truncate text-slate-200" title={String(r._id)}>{labelFn ? labelFn(r._id) : String(r._id)}</span>
            <span className="relative shrink-0 tabular-nums text-slate-400">{r.n}</span>
          </div>
        ))}
      </div>
    </div>
  )
}

function Tile({ label, value }) {
  return (
    <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-4">
      <div className="text-2xl font-semibold tabular-nums text-slate-100">{value ?? '—'}</div>
      <div className="mt-1 text-[11px] uppercase tracking-wider text-slate-500">{label}</div>
    </div>
  )
}

// Single-series volume over time (day/hour/minute buckets depending on the
// selected range): the count sits above every bar (touch has no hover), the
// bucket label still appears in a tooltip on hover/tap for context.
function DailyChart({ rows, title }) {
  const items = rows || []
  const max = items.reduce((m, r) => Math.max(m, r.n), 0)
  return (
    <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-4">
      <h2 className="text-[11px] font-semibold uppercase tracking-wider text-slate-400 mb-3">{title || 'Evenimente pe zi'}</h2>
      {items.length === 0 ? (
        <div className="text-xs text-slate-600">Nimic încă.</div>
      ) : (
        <div className="flex h-28 items-end gap-[2px] pt-3">
          {items.map(r => (
            <div key={r._id} className="group relative flex-1 rounded-t bg-amber-500/40 hover:bg-amber-400/70"
              style={{ height: `${max ? Math.max(4, (r.n / max) * 100) : 4}%` }}>
              <span className="pointer-events-none absolute -top-3 inset-x-0 truncate text-center text-[8px] leading-none tabular-nums text-slate-500">{r.n}</span>
              <div className="pointer-events-none absolute bottom-full left-1/2 z-10 mb-1 hidden -translate-x-1/2 whitespace-nowrap rounded bg-slate-800 px-1.5 py-0.5 text-[10px] text-slate-200 group-hover:block">
                {r._id}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

export default function AdminPage() {
  const [key, setKey] = useState('')
  const [entered, setEntered] = useState('')
  const [range, setRange] = useState('30')
  const [data, setData] = useState(null)
  const [error, setError] = useState(null)
  const [loading, setLoading] = useState(false)
  const [lastUpdated, setLastUpdated] = useState(null)
  const [nowTick, setNowTick] = useState(Date.now())

  useEffect(() => {
    try {
      const saved = localStorage.getItem('pj-admin-key')
      if (saved) setKey(saved)
    } catch {}
  }, [])

  // Ticks once a second only to redraw "actualizat acum Xs" — no network call.
  useEffect(() => {
    const t = setInterval(() => setNowTick(Date.now()), 1000)
    return () => clearInterval(t)
  }, [])

  const load = useCallback(async (k, r) => {
    if (!k) return
    setLoading(true)
    setError(null)
    try {
      const res = await fetch(`/api/admin/stats?range=${r}`, { headers: { 'X-Admin-Key': k } })
      if (res.status === 404) {
        try { localStorage.removeItem('pj-admin-key') } catch {}
        setKey('')
        setData(null)
        setError('Cheie greșită.')
        return
      }
      setData(await res.json())
      setLastUpdated(Date.now())
      try { localStorage.setItem('pj-admin-key', k) } catch {}
    } catch {
      setError('Serverul nu răspunde.')
    } finally {
      setLoading(false)
    }
  }, [])

  // Auto-refresh: cadence depends on the selected range (fast for live/today,
  // gentler for the day-count ranges) so the page never goes stale on its own.
  useEffect(() => {
    if (!key) return
    load(key, range)
    const poll = RANGE_CHOICES.find(c => c.key === range)?.poll || 60000
    const interval = setInterval(() => load(key, range), poll)
    return () => clearInterval(interval)
  }, [key, range, load])

  const searchModeLabel = id => (id === 'person' ? 'Persoane' : id === 'company' ? 'Firme' : String(id))
  const secondsAgo = lastUpdated ? Math.max(0, Math.round((nowTick - lastUpdated) / 1000)) : null

  if (!key) {
    return (
      <main className="flex min-h-screen items-center justify-center bg-slate-950 p-6">
        <form className="w-full max-w-xs space-y-3" onSubmit={e => { e.preventDefault(); if (entered.trim()) setKey(entered.trim()) }}>
          <h1 className="text-sm font-semibold text-slate-200">Statistici private</h1>
          <input type="password" value={entered} onChange={e => setEntered(e.target.value)} placeholder="Cheia de acces"
            className="w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-sm text-slate-100 outline-none focus:border-amber-500" />
          {error && <div className="text-xs text-red-400">{error}</div>}
          <button type="submit" className="w-full rounded-lg bg-amber-500 px-3 py-2 text-sm font-semibold text-slate-950 hover:bg-amber-400">Intră</button>
        </form>
      </main>
    )
  }

  return (
    <main className="min-h-screen bg-slate-950 p-4 sm:p-6">
      <div className="mx-auto max-w-6xl space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h1 className="text-sm font-semibold text-slate-200">paianjenul — comportamentul utilizatorilor</h1>
          <div className="flex items-center gap-3">
            {secondsAgo != null && (
              <span className="flex items-center gap-1.5 text-[11px] text-slate-500">
                {range === 'live' && <span className="h-1.5 w-1.5 rounded-full bg-emerald-400 animate-pulse" />}
                {loading ? 'se actualizează...' : `actualizat acum ${secondsAgo}s`}
              </span>
            )}
            <div className="flex gap-1">
              {RANGE_CHOICES.map(c => (
                <button key={c.key} onClick={() => setRange(c.key)}
                  className={`rounded-lg px-2.5 py-1 text-xs ${c.key === range ? 'bg-amber-500 font-semibold text-slate-950' : 'bg-slate-900 text-slate-400 hover:text-slate-200'}`}>
                  {c.label}
                </button>
              ))}
            </div>
          </div>
        </div>

        {loading && !data && <div className="text-xs text-slate-500">Se încarcă...</div>}
        {error && <div className="text-xs text-red-400">{error}</div>}

        {data && (
          <>
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              <Tile label={`Evenimente / ${RANGE_TILE_LABEL[range] || range + 'z'}`} value={data.events} />
              <Tile label="Vizitatori noi" value={data.visitors?.new} />
              <Tile label="Vizitatori reveniți" value={data.visitors?.returning} />
              <Tile label="Abonați (total)" value={(data.subscribersBySource || []).reduce((s, r) => s + r.n, 0)} />
            </div>

            <DailyChart rows={data.eventsPerDay} title={RANGE_CHART_TITLE[range]} />

            <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
              <TopList title="Cele mai căutate (termeni)" rows={data.topSearches} />
              <TopList title="Căutări pe mod" rows={data.searchesByMode} labelFn={searchModeLabel} />
              <TopList title="Click-uri pe secțiuni" rows={data.sectionClicks} />
              <TopList title="Județe căutate (filtre)" rows={data.topSearchedCounties} />
              <TopList title="Industrii căutate (CAEN, filtre)" rows={data.topSearchedCaen} />
              <TopList title="Județe vizualizate" rows={data.topCounties} />
              <TopList title="Localități vizualizate" rows={data.topLocalities} />
              <TopList title="Industrii vizualizate (CAEN)" rows={data.topCaen} />
              <TopList title="Firme cele mai văzute" rows={data.topCompanies} labelFn={id => (data.topCompanies.find(c => c._id === id)?.name) || id} />
              <TopList title="Abonați pe sursă" rows={data.subscribersBySource} />
            </div>
          </>
        )}
      </div>
    </main>
  )
}
