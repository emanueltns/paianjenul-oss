'use client'

import { useState, useEffect, useMemo } from 'react'
import { HERO_GRAPH, shortStatus, statusTone } from '@/lib/landing-content'

// Paper-note tone on the cream note itself; the same in both themes.
const NOTE_TONE = { ok: '#2f6b3f', warn: '#9a5208', bad: '#c42a12' }
// The selected-node panel sits on the themed card, so it uses theme tokens.
const PANEL_TONE = { ok: 'var(--lp-ok)', warn: 'var(--lp-warn)', bad: 'var(--lp-bad)' }
const TILTS = ['-1.2deg', '0deg', '1.4deg', '-0.8deg', '1deg']

async function liveStatus(cui) {
  const res = await fetch(`/api/anaf/company/${cui}`)
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const body = await res.json()
  return body?.data?.onrcStatusLabel || null
}

export function nodeHref(node) {
  if (node.kind === 'company') return `/investigate?cui=${node.cui}`
  if (node.href) return node.href
  return `/investigate?q=${encodeURIComponent(node.fullName || node.name)}&mod=persoana`
}

// The hero "exhibit": a pinboard of the real Nordis web. Statuses are bare
// ONRC labels, re-read from the live index on load so the LIVE tag holds.
export default function ExhibitGraph({ t, lang, onOpen }) {
  const [sel, setSel] = useState(HERO_GRAPH.initial)
  const [hover, setHover] = useState(null)
  const [statuses, setStatuses] = useState({})

  useEffect(() => {
    let on = true
    HERO_GRAPH.nodes.filter(n => n.kind === 'company').forEach(n => {
      liveStatus(n.cui)
        .then(s => { if (on && s) setStatuses(prev => ({ ...prev, [n.id]: s })) })
        .catch(() => {})
    })
    return () => { on = false }
  }, [])

  const focus = hover || sel
  const byId = useMemo(() => Object.fromEntries(HERO_GRAPH.nodes.map(n => [n.id, n])), [])
  const near = new Set([focus])
  HERO_GRAPH.edges.forEach(([a, b]) => { if (a === focus) near.add(b); if (b === focus) near.add(a) })

  const statusOf = n => statuses[n.id] || n.status
  const selected = byId[sel]
  const selStatus = selected.kind === 'company' ? statusOf(selected) : ''
  const selCount = HERO_GRAPH.edges.filter(([a, b]) => a === sel || b === sel).length

  return (
    <figure className="m-0 flex min-w-0 flex-col gap-3">
      <div className="lp-glass overflow-hidden rounded-[14px]" style={{ boxShadow: '0 30px 60px var(--lp-shadow), inset 0 1px 0 var(--lp-glass-inset)' }}>
        <div className="lp-mono flex items-center justify-between gap-3 border-b px-4 py-[11px] text-[11.5px] uppercase tracking-[0.06em]"
          style={{ borderColor: 'var(--lp-line)', color: 'var(--lp-dim)' }}>
          <span className="truncate">{t.hero.exhibit} · {t.hero.graphLabel}</span>
          <span className="flex shrink-0 items-center gap-1.5" style={{ color: 'var(--lp-accent-ink)' }}>
            <span className="block h-1.5 w-1.5 rounded-full" style={{ background: 'var(--lp-accent)' }} />{t.hero.live}
          </span>
        </div>

        <div className="lp-board relative aspect-[1/1.02] sm:aspect-[1/0.76]">
          <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true" className="pointer-events-none absolute inset-0 h-full w-full">
            {HERO_GRAPH.edges.map(([a, b]) => {
              const hi = a === focus || b === focus
              return (
                <line key={`${a}-${b}`} x1={byId[a].x} y1={byId[a].y} x2={byId[b].x} y2={byId[b].y}
                  stroke={hi ? 'var(--lp-accent)' : 'var(--lp-edge)'} strokeWidth={hi ? 2.5 : 1.2}
                  vectorEffect="non-scaling-stroke" style={{ transition: 'stroke .2s, stroke-width .2s' }} />
              )
            })}
          </svg>

          {HERO_GRAPH.nodes.map((n, i) => {
            const isSel = n.id === sel
            const isNear = near.has(n.id)
            const person = n.kind === 'person'
            const status = person ? '' : statusOf(n)
            return (
              <button key={n.id} type="button"
                onClick={() => setSel(n.id)}
                onMouseEnter={() => setHover(n.id)} onMouseLeave={() => setHover(null)}
                onFocus={() => setHover(n.id)} onBlur={() => setHover(null)}
                aria-pressed={isSel}
                aria-label={person ? `${n.fullName}, ${n.role[lang]}` : `${n.name}, CUI ${n.cui}, ${status}`}
                className="absolute cursor-pointer border-0 bg-transparent p-0 text-left"
                style={{
                  left: `${n.x}%`, top: `${n.y}%`,
                  width: person ? 'auto' : 'min(30%, 170px)',
                  transform: `translate(-50%, -50%) rotate(${isSel ? '0deg' : TILTS[i % TILTS.length]})`,
                  opacity: isNear ? 1 : 0.38,
                  transition: 'opacity .2s, transform .2s',
                  fontFamily: 'inherit',
                }}>
                <span className="absolute left-1/2 top-[-5px] z-[1] -ml-[5px] block h-2.5 w-2.5 rounded-full"
                  style={{ background: isSel || isNear ? '#e8381c' : '#6b7079', boxShadow: '0 2px 4px rgba(0,0,0,0.5)' }} />
                {person ? (
                  <span className="flex items-center gap-2 rounded-[2px] py-1.5 pl-1.5 pr-2.5 sm:gap-[9px] sm:py-2 sm:pl-2 sm:pr-3"
                    style={{ background: '#1f2329', color: '#ecebe8', outline: `2px solid ${isSel ? '#e8381c' : '#3a3f47'}`, boxShadow: '0 6px 14px var(--lp-note-shadow)' }}>
                    <span className="lp-mono flex h-[26px] w-[26px] shrink-0 items-center justify-center text-[10px] font-semibold sm:h-[30px] sm:w-[30px] sm:text-[11px]"
                      style={{ background: '#2a2e35', border: '1px solid #3a3f47', color: '#ecebe8' }}>{n.initials}</span>
                    <span className="flex flex-col gap-px">
                      <span className="whitespace-nowrap text-[11px] font-bold sm:text-[12px]">{n.name}</span>
                      <span className="lp-mono text-[9.5px] sm:text-[10.5px]" style={{ color: '#9aa0a8' }}>{n.role[lang]}</span>
                    </span>
                  </span>
                ) : (
                  <span className="flex flex-col gap-[3px] rounded-[2px] px-2 pb-2 pt-2.5 sm:px-[11px] sm:pb-[9px] sm:pt-[10px]"
                    style={{ background: isSel ? 'var(--lp-note-sel)' : 'var(--lp-note)', color: '#15171a', outline: `2px solid ${isSel ? '#e8381c' : 'transparent'}`, boxShadow: '0 6px 14px var(--lp-note-shadow)' }}>
                    <span className="break-words text-[9.5px] font-bold leading-[1.25] sm:text-[11px]">{n.name}</span>
                    <span className="lp-mono text-[9px] sm:text-[10px]" style={{ color: '#5b5a55' }}>CUI {n.cui}</span>
                    <span className="lp-mono text-[9px] font-semibold uppercase tracking-[0.04em] sm:text-[10px]" style={{ color: NOTE_TONE[statusTone(status)] }}>
                      {shortStatus(status, lang)}
                    </span>
                  </span>
                )}
              </button>
            )
          })}
        </div>

        <div className="flex flex-wrap items-center gap-x-5 gap-y-3 border-t px-4 py-3.5" style={{ borderColor: 'var(--lp-line)' }}>
          <div className="flex min-w-[200px] flex-1 flex-col gap-1">
            <span className="lp-mono text-[11px] uppercase tracking-[0.06em]" style={{ color: 'var(--lp-dim)' }}>
              {selected.kind === 'person' ? t.hero.person : t.hero.company} · {selCount} {t.hero.links}
            </span>
            <span className="text-[15px] font-semibold" style={{ color: 'var(--lp-heading)' }}>
              {selected.kind === 'person' ? selected.fullName : selected.name}
            </span>
            <span className="text-[12.5px]" style={{ color: 'var(--lp-muted-2)' }}>
              {selected.kind === 'person' ? selected.role[lang] : `CUI ${selected.cui} `}
              {selStatus && <b className="font-semibold" style={{ color: PANEL_TONE[statusTone(selStatus)] }}>{shortStatus(selStatus, lang)}</b>}
            </span>
          </div>
          <a href={nodeHref(selected)} onClick={e => { e.preventDefault(); onOpen(nodeHref(selected)) }}
            className="lp-btn-ghost-accent flex h-[38px] items-center gap-2.5 rounded-lg px-3.5 text-[13.5px]">
            <span>{t.hero.openNode}</span><span aria-hidden="true">→</span>
          </a>
        </div>
      </div>
      <figcaption className="max-w-[60ch] text-[13px] leading-normal" style={{ color: 'var(--lp-dim)' }}>{t.hero.caption}</figcaption>
    </figure>
  )
}
