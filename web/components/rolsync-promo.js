'use client'

import { useEffect, useRef } from 'react'
import { useFeatureFlags, whenFlags } from '@/lib/feature-flags'
import { isPublicCui } from '@/lib/investigate-client'

const href = source => `https://www.freeapp.ai/rolsync/?utm_source=paianjenul&utm_medium=${source}&utm_campaign=rolsync-box`

// The ROLSync promo beside a firm's figures, in the first screen (styles in
// components/investigate/investigate.css, .inv-top). `source` names the
// screen: "firma" for the indexed /firma pages, "investigate" for the search
// tool. It prefixes the Umami events and is the utm_medium, so a visit says
// where it came from. The /firma pages are cached a week, so the switch is
// read here: only an explicit false hides the promo.
export default function RolsyncPromo({ source, cui }) {
  const flags = useFeatureFlags()
  if (flags['rolsync-box'] === false) return null
  return <Promo source={source} cui={cui} />
}

// What the server rendered in the promo's place, shown while it is off.
export function WhenPromoOff({ children }) {
  const flags = useFeatureFlags()
  return flags['rolsync-box'] === false ? children : null
}

// ClickEvents (components/click-events.js) counts the clicks from the
// data-track attributes; the page that shows the promo mounts it. "Seen" is
// sent here, once per firm shown, so clicks can be read against the visitors
// who actually had the promo on screen.
function Promo({ source, cui }) {
  const box = useRef(null)
  const video = useRef(null)
  // A sole trader filed under a CNP comes as a token; it stays out of analytics.
  const id = isPublicCui(cui) ? { cui: String(cui) } : {}

  useEffect(() => {
    const el = box.current
    const vid = video.current
    if (!el || typeof IntersectionObserver === 'undefined') return
    const still = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
    let seen = false
    let inView = false
    let on = false
    const send = () => {
      if (seen || !on || !inView || !window.umami?.track) return
      seen = true
      window.umami.track(`${source}-rolsync-vazut`, id)
    }
    const io = new IntersectionObserver(([entry]) => {
      inView = entry.isIntersecting
      send()
      if (!vid || still) return
      if (inView) {
        vid.muted = true
        vid.play().catch(() => {})
      } else {
        vid.pause()
      }
    }, { threshold: 0.4 })
    io.observe(el)
    // The promo shows before the switches answer; a promo switched off
    // vanishes when they do, and is not counted as seen.
    whenFlags().then(f => { if (f['rolsync-box'] !== false) { on = true; send() } })
    // Umami arrives after hydration, or only when the visitor accepts
    // analytics, which can be while the promo is already in view.
    const onScript = e => { if (e.target.tagName === 'SCRIPT') send() }
    document.addEventListener('load', onScript, true)
    return () => {
      seen = true
      io.disconnect()
      document.removeEventListener('load', onScript, true)
    }
  }, [source, cui])

  const link = { href: href(source), target: '_blank', rel: 'sponsored noopener', 'data-track': `${source}-rolsync`, 'data-track-cui': id.cui }
  return (
    <section ref={box} className="lp-glass inv-card inv-promo" aria-label="ROLSync, produs Freeapp">
      <div className="inv-sec-h">
        <span className="inv-promo-t">Contabil?</span>
        <span className="inv-hint">Produs Freeapp</span>
      </div>
      <div className="inv-promo-body">
        <a {...link} className="inv-promo-media" tabIndex={-1} aria-hidden="true" data-track-loc="video">
          <video ref={video} muted loop playsInline preload="none" poster="/promo/rolsync-fisa.jpg" width="960" height="540">
            <source src="/promo/rolsync-fisa-taxe.mp4" type="video/mp4" />
          </video>
        </a>
        <div className="inv-promo-copy">
          <div className="inv-promo-words">
            <p className="inv-promo-lead">Verifică fișa pe plătitor din SPV în câteva secunde.</p>
            <p className="inv-promo-text">ROLSync compară fiecare taxă cu totalul ANAF.</p>
          </div>
          <div className="inv-promo-cta">
            <a {...link} className="lp-btn inv-btn inv-promo-btn" data-track-loc="buton">
              Încearcă ROLSync <span aria-hidden="true">→</span>
            </a>
            <span className="inv-hint inv-promo-note">Prima fișă gratuit, fără cont</span>
          </div>
        </div>
      </div>
    </section>
  )
}
