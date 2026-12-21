'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import { Download, Loader2, RotateCw, ShieldCheck, Square } from 'lucide-react'
import { openAccountDialog } from '@/components/account'
import { proHeaders, track } from '@/lib/investigate-client'
import ProGate from './pro-gate'
import './bulk-sanctions.css'

// The list goes to the server in chunks of 50, one after another, so a
// 500-firm list shows its progress and no single request runs long.
const CHUNK = 50
const MAX_CUIS = 500

const STATUS = {
  match: { label: 'Pe listă, CUI confirmat', tone: 'bad' },
  possible: { label: 'Posibilă potrivire', tone: 'warn' },
  error: { label: 'Neverificată', tone: 'warn' },
  not_found: { label: 'Negăsită în registru', tone: 'dim' },
  clean: { label: 'Fără potrivire', tone: 'ok' },
}
const ORDER = Object.keys(STATUS)

// The browser's reading of the paste, for the count and the warnings; the
// server parses the list again and is the one that refuses.
function readList(text) {
  const cuis = []
  const invalid = []
  const seen = new Set()
  for (const entry of text.replace(/\bRO\s+(?=\d)/gi, 'RO').split(/[\s,;]+/)) {
    if (!entry) continue
    const m = /^(?:ro)?(\d{2,10})$/i.exec(entry)
    if (!m) invalid.push(entry)
    else if (!seen.has(Number(m[1]))) {
      seen.add(Number(m[1]))
      cuis.push(Number(m[1]))
    }
  }
  return { cuis, invalid }
}

const post = (url, body, signal) => fetch(url, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', ...proHeaders() },
  body: JSON.stringify(body),
  signal,
})

// Romanian puts "de" before a plural noun from 20 on: 19 firme, 20 de firme.
const count = (n, one, many) => (n === 1 ? `1 ${one}` : `${n}${n >= 20 && (n % 100 === 0 || n % 100 >= 20) ? ' de' : ''} ${many}`)

// Verificare sancțiuni în masă (Pro): paste up to 500 CUIs, each firm and its
// administrators are screened on the EU, UN and OFAC lists. The server
// refuses a caller without the plan; the lock here only decides what shows.
export default function BulkSanctions({ isPro, onOpenCompany }) {
  return (
    <section className="lp-glass inv-card inv-box bs-panel" aria-label="Verificare sancțiuni în masă">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3><ShieldCheck size={15} aria-hidden="true" /> Verificare sancțiuni în masă {!isPro && <span className="inv-pro-tag">PRO</span>}</h3>
        <span className="inv-hint">până la {count(MAX_CUIS, 'CUI', 'CUI-uri')} · UE, ONU, OFAC</span>
      </div>
      <ProGate isPro={isPro} title="Verificare sancțiuni în masă"
        text={`Lipește o listă de până la ${MAX_CUIS} de CUI-uri: verificăm fiecare firmă și administratorii ei pe listele UE, ONU și OFAC. Export Excel inclus.`}
        preview={<Preview />}>
        <Screening onOpenCompany={onOpenCompany} />
      </ProGate>
    </section>
  )
}

function Screening({ onOpenCompany }) {
  const [text, setText] = useState('')
  const [rows, setRows] = useState([])
  const [queue, setQueue] = useState([])
  const [meta, setMeta] = useState({ builtAt: null, checkedAt: null })
  const [running, setRunning] = useState(false)
  const [error, setError] = useState(null)
  const [locked, setLocked] = useState(false)
  const [disabled, setDisabled] = useState(false)
  const [onlyFlagged, setOnlyFlagged] = useState(false)
  const [downloading, setDownloading] = useState(false)
  const abortRef = useRef(null)
  useEffect(() => () => abortRef.current?.abort(), [])

  const list = useMemo(() => readList(text), [text])
  const tooMany = list.cuis.length > MAX_CUIS
  const done = useMemo(() => new Set(rows.map(r => r.cui)), [rows])
  const left = queue.filter(c => !done.has(c))

  const run = async (cuis, fresh) => {
    const controller = new AbortController()
    abortRef.current = controller
    setRunning(true)
    setError(null)
    if (fresh) {
      setRows([])
      setQueue(cuis)
      setOnlyFlagged(false)
      track({ type: 'ui', section: 'bulk-sanctions' })
    }
    try {
      for (let i = 0; i < cuis.length; i += CHUNK) {
        const res = await post('/api/sanctions/bulk', { cuis: cuis.slice(i, i + CHUNK) }, controller.signal)
        const json = await res.json().catch(() => null)
        if (res.status === 402) { setLocked(true); return }
        if (json?.disabled) { setDisabled(true); return }
        if (!res.ok || !json?.success) throw new Error(json?.error || `HTTP ${res.status}`)
        setRows(prev => [...prev, ...json.data.rows])
        setMeta({ builtAt: json.data.builtAt, checkedAt: json.data.checkedAt })
      }
    } catch (e) {
      if (e.name !== 'AbortError') setError(e.message && !/^HTTP/.test(e.message) ? e.message : 'Verificarea s-a oprit: serverul nu a răspuns.')
    } finally {
      setRunning(false)
    }
  }

  const start = () => {
    if (!list.cuis.length || list.invalid.length || tooMany || running) return
    run(list.cuis, true)
  }

  const download = async () => {
    setDownloading(true)
    setError(null)
    try {
      const res = await post('/api/sanctions/bulk/xlsx', { rows, ...meta })
      if (res.status === 402) { setLocked(true); return }
      if (!res.ok || (res.headers.get('content-type') || '').includes('json')) {
        const json = await res.json().catch(() => null)
        if (json?.disabled) { setDisabled(true); return }
        throw new Error()
      }
      const a = document.createElement('a')
      a.href = URL.createObjectURL(await res.blob())
      a.download = `sanctiuni-${new Date().toISOString().slice(0, 10)}.xlsx`
      a.click()
      URL.revokeObjectURL(a.href)
    } catch {
      setError('Fișierul Excel nu a putut fi generat. Încearcă din nou.')
    } finally {
      setDownloading(false)
    }
  }

  const totals = Object.fromEntries(ORDER.map(s => [s, rows.filter(r => r.status === s).length]))
  const flagged = totals.match + totals.possible
  const shown = useMemo(() => {
    const at = new Map(queue.map((c, i) => [c, i]))
    return rows.filter(r => !onlyFlagged || r.status === 'match' || r.status === 'possible')
      .sort((a, b) => ORDER.indexOf(a.status) - ORDER.indexOf(b.status) || at.get(a.cui) - at.get(b.cui))
  }, [rows, queue, onlyFlagged])
  const total = queue.length
  const pct = total ? Math.round((rows.length / total) * 100) : 0

  if (disabled) return <p>Verificarea în masă este oprită momentan. Verificarea pe o singură firmă rămâne pe fișa ei.</p>
  if (locked) {
    return (
      <div className="flex flex-col items-start gap-2">
        <p>Verificarea în masă face parte din planul Pro, iar contul acesta nu îl are activ.</p>
        <button type="button" className="lp-btn inv-btn sm" onClick={() => openAccountDialog('upgrade')}>Vezi planul Pro</button>
      </div>
    )
  }

  return (
    <div className="flex flex-col gap-3">
      <label className="inv-field bs-input">
        <span>CUI-uri, unul pe rând sau separate prin virgulă</span>
        <textarea value={text} onChange={e => setText(e.target.value)} rows={6} disabled={running}
          placeholder={'RO14399840\n1590082, RO 160796'} spellCheck={false} />
      </label>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="inv-hint" aria-live="polite">
          {list.cuis.length ? count(list.cuis.length, 'CUI', 'CUI-uri') : 'Niciun CUI încă'}
          {tooMany && ` · cel mult ${MAX_CUIS} o dată`}
        </span>
        <div className="flex gap-2">
          {running && (
            <button type="button" className="lp-btn-outline inv-btn sm" onClick={() => abortRef.current?.abort()}>
              <Square size={12} /> Oprește
            </button>
          )}
          <button type="button" className="lp-btn inv-btn sm" onClick={start}
            disabled={running || !list.cuis.length || list.invalid.length > 0 || tooMany}>
            {running ? <Loader2 size={13} className="animate-spin" /> : <ShieldCheck size={13} />} Verifică lista
          </button>
        </div>
      </div>
      {list.invalid.length > 0 && (
        <p className="bs-warn">Nu sunt CUI-uri, corectează-le sau șterge-le: {list.invalid.slice(0, 12).join(', ')}{list.invalid.length > 12 ? ` și încă ${list.invalid.length - 12}` : ''}</p>
      )}

      {total > 0 && (
        <div className="flex flex-col gap-1.5">
          <div className="bs-progress" role="progressbar" aria-valuemin={0} aria-valuemax={total} aria-valuenow={rows.length}
            aria-label="Progresul verificării"><span style={{ width: `${pct}%` }} /></div>
          <span className="inv-hint">{running ? 'Verificăm' : 'Verificate'}: {rows.length} din {count(total, 'firmă', 'firme')}</span>
        </div>
      )}
      {error && <p className="bs-warn">{error}</p>}
      {!running && left.length > 0 && rows.length > 0 && (
        <button type="button" className="lp-btn-outline inv-btn sm self-start" onClick={() => run(left, false)}>
          <RotateCw size={12} /> Continuă cu restul ({left.length})
        </button>
      )}

      {rows.length > 0 && (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="bs-totals">
              <span className="bad">Pe listă (CUI): {totals.match}</span>
              <span className="warn">Posibile: {totals.possible}</span>
              <span className="ok">Fără potrivire: {totals.clean}</span>
              {totals.not_found > 0 && <span>Negăsite: {totals.not_found}</span>}
              {totals.error > 0 && <span className="warn">Neverificate: {totals.error}</span>}
            </div>
            <div className="flex gap-2">
              <button type="button" className="bs-chip" aria-pressed={onlyFlagged} onClick={() => setOnlyFlagged(v => !v)} disabled={!flagged && !onlyFlagged}>
                Doar cu potriviri ({flagged})
              </button>
              <button type="button" className="lp-btn-outline inv-btn sm" onClick={download} disabled={running || downloading}>
                {downloading ? <Loader2 size={12} className="animate-spin" /> : <Download size={12} />} Excel
              </button>
            </div>
          </div>
          <ResultsTable rows={shown} onOpenCompany={onOpenCompany} />
          <p className="inv-hint bs-note">
            O firmă e „pe listă” doar când intrarea de pe listele UE, ONU sau SUA (OFAC) are CUI-ul ei. Un nume identic fără CUI confirmat e o posibilă potrivire, de verificat pe lista oficială. Lipsa unei potriviri nu e o garanție juridică.
            {meta.builtAt && ` Liste actualizate: ${new Date(meta.builtAt).toLocaleString('ro-RO')}.`}
          </p>
        </>
      )}
    </div>
  )
}

function FirmCell({ row, onOpenCompany }) {
  if (!row.name) return <span className="inv-hint">fără nume în registru</span>
  return (
    <>
      {onOpenCompany
        ? <button type="button" className="bs-firm" onClick={() => onOpenCompany(row.cui)}>{row.name}</button>
        : <a className="bs-firm" href={`/investigate?cui=${row.cui}`} target="_blank" rel="noopener">{row.name}</a>}
      {row.state && <span className="inv-hint block">{row.state}</span>}
    </>
  )
}

function HitsCell({ row }) {
  if (row.hits.length) {
    return (
      <ul className="bs-hits">
        {row.hits.map((h, i) => (
          <li key={i}>
            <b>{h.subject === 'firm' ? 'Firma' : h.who}</b>{h.role ? ` (${h.role})` : ''}: {h.entry}
            <span className="inv-hint block">{h.list}{h.program ? ` · ${h.program}` : ''} · {h.ref} · {h.reason}</span>
          </li>
        ))}
      </ul>
    )
  }
  if (row.status === 'error') return <span>{row.error || 'Sursa nu a răspuns.'} Încearcă din nou.</span>
  if (row.status === 'not_found') return <span className="inv-hint">Nu există în registrul comerțului.</span>
  return (
    <span className="inv-hint">
      {row.screened === 1 ? 'firma, fără administratori în registru' : `firma și ${count(row.screened - 1, 'administrator', 'administratori')}`}
      {row.skipped > 0 && `; ${row.skipped} neverificați`}
    </span>
  )
}

function ResultsTable({ rows, onOpenCompany }) {
  return (
    <div className="bs-table">
      <table>
        <thead>
          <tr><th>CUI</th><th>Firmă</th><th>Rezultat</th><th>Pe liste</th></tr>
        </thead>
        <tbody>
          {rows.map(r => (
            <tr key={r.cui} data-status={r.status}>
              <td className="lp-mono" data-label="CUI"><div>{r.cui}</div></td>
              <td data-label="Firmă"><div><FirmCell row={r} onOpenCompany={onOpenCompany} /></div></td>
              <td data-label="Rezultat"><div><span className={`bs-status ${STATUS[r.status].tone}`}>{STATUS[r.status].label}</span></div></td>
              <td data-label="Pe liste"><div><HitsCell row={r} /></div></td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

// What a visitor without Pro sees under the lock: made-up firms only, never
// a real result.
function Preview() {
  const sample = [
    { cui: 12345678, name: 'EXEMPLU DISTRIBUȚIE SRL', status: 'clean', hits: [], screened: 3 },
    { cui: 23456789, name: 'FIRMĂ DE TEST SA', status: 'possible', hits: [{ subject: 'person', who: 'ION EXEMPLU', role: 'Administrator', entry: 'EXEMPLU, Ion', list: 'EU', ref: 'EU.0000.00', score: 0.67, reason: 'nume asemănător (scor 0,67)' }] },
    { cui: 34567890, name: 'ALT EXEMPLU SRL', status: 'clean', hits: [], screened: 2 },
  ]
  return (
    <div className="flex flex-col gap-3">
      <label className="inv-field bs-input">
        <span>CUI-uri, unul pe rând sau separate prin virgulă</span>
        <textarea rows={3} readOnly value={'RO12345678\n23456789, RO 34567890'} tabIndex={-1} />
      </label>
      <ResultsTable rows={sample} />
    </div>
  )
}
