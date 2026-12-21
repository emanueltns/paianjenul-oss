'use client'

import { AlertTriangle, Loader2, RefreshCw } from 'lucide-react'
import { PUBLIC_DATA_URL } from '@/lib/legal-links'

// One firm's risk analysis in the card style: the figures read from the
// newest filing, then each check with its outcome, so a clean firm shows what
// was checked instead of one empty line. Version 2 is the data server's
// answer (risk.py) and brings its own summary; an answer without a version is
// the fallback from lib/risk-analysis.js, run when risk-v2 is switched off.
const LEVEL = {
  high: { tone: 'bad', label: 'Risc ridicat' },
  medium: { tone: 'warn', label: 'Risc moderat' },
  low: { tone: 'ok', label: 'Risc scăzut' },
  partial: { tone: 'neutral', label: 'Verificare incompletă' },
  clean: { tone: 'ok', label: 'Fără semnale' },
}
// 'na': the check does not apply to this firm. 'info' (court cases against
// the firm) is shown, not scored, so it gets no tone.
const TONE = { flag: { high: 'bad', medium: 'warn' }, ok: 'ok', unknown: 'muted', na: 'muted' }
// inv-fisc-row has ok/bad/num tones only.
const INLINE = { warn: { color: 'var(--lp-warn)' }, muted: { color: 'var(--lp-muted-2)', fontWeight: 500 } }

function Row({ label, value, tone }) {
  return (
    <div className="inv-fisc-row">
      <span>{label}</span>
      <b className={INLINE[tone] ? '' : tone || ''} style={INLINE[tone]}>{value}</b>
    </div>
  )
}

function summary({ flagged, skipped, checks, year }) {
  const total = checks.length
  const notRun = skipped === 1 ? 'O verificare nu a putut fi făcută' : `${skipped} verificări nu au putut fi făcute`
  const tail = skipped ? ` ${notRun}: lipsesc date sau firma nu are cifră de afaceri.` : ''
  if (flagged) return `${flagged} din ${total} verificări ${flagged === 1 ? 'a găsit' : 'au găsit'} un semnal în bilanțul pe ${year}.${tail}`
  if (skipped === total) return `Niciuna dintre cele ${total} verificări nu a putut fi făcută pe bilanțul pe ${year}.`
  if (skipped) return `Verificările făcute (${total - skipped} din ${total}) nu au găsit un semnal în bilanțul pe ${year}.${tail}`
  return `Niciuna dintre cele ${total} verificări nu a găsit un semnal în bilanțul pe ${year}.`
}

export function RiskResult({ result, onRetry }) {
  if (result.error) {
    return (
      <>
        <p>{result.error === 'busy'
          ? 'Prea multe cereri într-un minut. Încearcă din nou peste câteva secunde.'
          : 'Analiza nu a putut fi făcută acum.'}</p>
        <button type="button" className="lp-btn-outline inv-btn sm self-start" onClick={onRetry}><RefreshCw size={13} /> Încearcă din nou</button>
      </>
    )
  }
  const v2 = result.version === 2
  // The register, ANAF and the courts still answer for a firm with no filing.
  if (!result.hasData && !v2) return <p>ANAF nu are bilanțuri depuse pentru această firmă, deci nu avem ce analiza.</p>
  const level = LEVEL[result.riskLevel] || LEVEL.partial
  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        <span className={`inv-pill ${level.tone}`}><i aria-hidden="true" />{level.label}</span>
        {result.year && <span className="inv-hint">bilanțul pe {result.year}</span>}
      </div>
      <p>{v2 ? result.summary : summary(result)}</p>
      {result.peerNote && <div className="inv-hint">{result.peerNote}</div>}
      {result.pending && (result.polling
        ? <p className="inv-hint flex items-center gap-2"><Loader2 size={13} className="animate-spin" aria-hidden="true" /> Portalul instanțelor încă răspunde. Verificăm din nou în câteva secunde.</p>
        : (
          <div className="flex flex-wrap items-center gap-2">
            <span className="inv-hint">Portalul instanțelor nu a terminat de răspuns.</span>
            <button type="button" className="lp-btn-outline inv-btn sm" onClick={onRetry}><RefreshCw size={13} /> Încearcă din nou</button>
          </div>
        ))}
      <div className="grid gap-x-6 gap-y-3" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))' }}>
        {result.figures.length > 0 && (
          <div className="inv-fisc">
            {result.figures.map(f => <Row key={f.label} label={f.label} value={f.value} />)}
          </div>
        )}
        <div className="inv-fisc">
          {result.checks.map(c => (
            <Row key={c.id} label={c.label} value={c.value}
              tone={c.state === 'flag' ? TONE.flag[c.severity] : TONE[c.state]} />
          ))}
        </div>
      </div>
      <div className="inv-hint">
        {v2
          ? 'Calculat automat din registrul comerțului, ANAF, portalul instanțelor și bilanțurile publice, comparate cu firmele din același domeniu.'
          : 'Calculat automat din bilanțurile publice ANAF.'} Nu este o evaluare profesională, juridică sau financiară și
        privește firma, nu persoanele din ea. <a href={PUBLIC_DATA_URL} className="underline underline-offset-2">Cum calculăm</a>
      </div>
    </>
  )
}

export function RiskButton({ loading, onRun, className = '', label = 'Analiza de risc', ...rest }) {
  return (
    <button type="button" className={`lp-btn-outline inv-btn ${className}`} onClick={onRun} disabled={loading} {...rest}>
      {loading
        ? <><Loader2 size={14} className="animate-spin" aria-hidden="true" /> Se analizează...</>
        : <><AlertTriangle size={14} aria-hidden="true" /> {label}</>}
    </button>
  )
}

// The network details panel: the button and, once run, the result for the
// firm the panel shows. The page keeps one result, tagged with its CUI, so
// another firm's result never shows here.
export default function RiskBlock({ cui, riskAnalysis, loadingRisk, onRun }) {
  const result = riskAnalysis?.cui === cui ? riskAnalysis : null
  return (
    <div className="inv-box" style={{ padding: 0 }}>
      <RiskButton loading={loadingRisk === cui} onRun={onRun} className="sm w-full" />
      {result && <RiskResult result={result} onRetry={onRun} />}
    </div>
  )
}
