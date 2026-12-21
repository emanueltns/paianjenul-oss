'use client'

import { ArrowRight, Upload, RotateCcw, HeartHandshake, ShieldCheck } from 'lucide-react'
import MadeWith from '@/components/site/made-with'
import { CookieSettingsLink } from '@/components/cookie-consent'
import AdvancedSearch from './advanced-search'
import { useFeatureFlags } from '@/lib/feature-flags'
import { PUBLIC_DATA_URL } from '@/lib/legal-links'

// The Nordis case from the landing's exhibit, so both pages tell one story.
const EXAMPLES = [
  { kind: 'firmă', q: 'Nordis Property' },
  { kind: 'cui', q: '43301023' },
  { kind: 'persoană', q: 'Popescu Ion' },
]

export function SearchBox({ value, onChange, onSubmit, compact = false, autoFocus = false }) {
  return (
    <form role="search" className={`lp-glass inv-search ${compact ? 'compact' : ''}`}
      style={compact ? undefined : { boxShadow: '0 0 0 4px rgba(232,56,28,0.10), 0 20px 40px var(--lp-shadow)' }}
      onSubmit={e => { e.preventDefault(); onSubmit(value) }}>
      <span className="gt" aria-hidden="true">&gt;</span>
      <input value={value} onChange={e => onChange(e.target.value)} autoFocus={autoFocus}
        placeholder="Firmă, CUI, persoană" aria-label="Caută firmă, CUI sau persoană" enterKeyHint="search" />
      {compact ? (
        <button type="submit" className="lp-btn inv-btn sm" aria-label="Caută"><ArrowRight size={15} /></button>
      ) : (
        <button type="submit" className="lp-btn inv-btn" style={{ height: 46 }}>Caută <ArrowRight size={15} aria-hidden="true" /></button>
      )}
    </form>
  )
}

export default function SearchHome({ query, setQuery, onSearch, isPro, onOpenCompany, onImport, graphName, graphSize, onContinue }) {
  const flags = useFeatureFlags()
  return (
    <div className="inv-wrap">
      <div className="inv-hero">
        <span className="inv-kicker" style={{ color: 'var(--lp-accent-ink)' }}>● Dosar nou</span>
        <h1>Cine e în spatele <span>firmei?</span></h1>
        <p>Scrie numele unei firme, un CUI sau numele unei persoane. Primești fișa, oamenii și legăturile.</p>
        <SearchBox value={query} onChange={setQuery} onSubmit={onSearch} />
        <div className="inv-chips">
          <span className="inv-kicker">Exemple</span>
          {EXAMPLES.map(e => (
            <button key={e.q} type="button" className="inv-chip" onClick={() => { setQuery(e.q); onSearch(e.q) }}>
              <span className="k">{e.kind}</span>{e.q}
            </button>
          ))}
        </div>
        <AdvancedSearch isPro={isPro} onOpenCompany={onOpenCompany} />
        <div className="inv-links">
          <button type="button" onClick={onImport}><Upload size={14} aria-hidden="true" /> Importă o investigație (JSON) {!isPro && <span className="inv-pro-tag">PRO</span>}</button>
          {graphSize > 0 && (
            <button type="button" onClick={onContinue}>
              <RotateCcw size={14} aria-hidden="true" /> Continuă investigația{graphName ? `: ${graphName}` : ''} ({graphSize} noduri)
            </button>
          )}
          {flags.ngos && (
            <a href="/ong"><HeartHandshake size={14} aria-hidden="true" /> ONG-uri: asociații și fundații</a>
          )}
          {flags['bulk-sanctions'] && (
            <a href="/sanctiuni"><ShieldCheck size={14} aria-hidden="true" /> Sancțiuni pentru o listă de firme {!isPro && <span className="inv-pro-tag">PRO</span>}</a>
          )}
        </div>
      </div>
      <div className="inv-how">
        <div className="lp-glass inv-card"><span className="n">01</span><b>Caută</b><span>O singură casetă pentru firme, CUI și persoane.</span></div>
        <div className="lp-glass inv-card"><span className="n">02</span><b>Citește fișa</b><span>Stare, oameni, bilanțuri și sancțiuni, pe un singur ecran.</span></div>
        <div className="lp-glass inv-card"><span className="n">03</span><b>Vezi rețeaua</b><span>Un buton deschide pânza cu legăturile, apoi Deep Scan.</span></div>
      </div>
      <footer className="inv-foot-credit"><MadeWith /><a href={PUBLIC_DATA_URL} className="lp-link-dim text-[13px]">Date publice despre persoane</a><CookieSettingsLink className="lp-link-dim text-[13px]" /></footer>
    </div>
  )
}
