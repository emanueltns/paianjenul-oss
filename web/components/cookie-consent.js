'use client'

import { PRIVACY_URL } from '@/lib/legal-links'
import { useState, useEffect } from 'react'
import Script from 'next/script'
import { THEME_KEY, resolveTheme, readStored } from '@/lib/landing-theme'
import { readConsent, saveConsent, onConsentOpen, openConsentSettings, clearAnalyticsCookies } from '@/lib/consent'

// Visit statistics go to the Umami instance named in the settings, and to
// nobody when they are unset.
const UMAMI_SRC = process.env.NEXT_PUBLIC_UMAMI_SRC || ''
const UMAMI_ID = process.env.NEXT_PUBLIC_UMAMI_ID || ''

export default function CookieConsent() {
  const [consent, setConsent] = useState(null) // null = not decided, 'all' | 'necessary'
  const [visible, setVisible] = useState(false)
  // Rendered by the root layout, outside every .lp root, so it resolves the
  // site theme itself (same key and hour rule as the pages).
  const [theme, setTheme] = useState('dark')

  useEffect(() => {
    setTheme(resolveTheme(readStored(THEME_KEY)))
    const stored = readConsent()
    if (stored) setConsent(stored)
    else setVisible(true)
    return onConsentOpen(() => {
      setTheme(resolveTheme(readStored(THEME_KEY)))
      setVisible(true)
    })
  }, [])

  const choose = (choice) => {
    const before = consent
    saveConsent(choice)
    setConsent(choice)
    setVisible(false)
    // A running script cannot be unloaded: a withdrawal reloads, and the
    // reloaded page does not load Umami.
    if (before === 'all' && choice !== 'all') {
      clearAnalyticsCookies()
      window.location.reload()
    }
  }

  return (
    <>
      {/* Umami loads only after "Accept toate". */}
      {consent === 'all' && UMAMI_SRC && UMAMI_ID && (
        <Script src={UMAMI_SRC} data-website-id={UMAMI_ID} strategy="afterInteractive" />
      )}

      {/* Cookie consent: a small corner pill, never over page content. Bottom
          left, because the Feedback button owns the bottom-right corner. */}
      {visible && (
        <div className="cookie-bar fixed bottom-3 left-3 z-[9999] max-w-[240px] sm:max-w-[300px]" role="dialog" aria-label="Setări cookie">
          <div className="cc-box" data-cc-theme={theme}>
            <p>
              Statistici de vizitare (Umami, pe serverul nostru), doar cu acordul tău.
              {' '}
              <a href={PRIVACY_URL}>Detalii</a>
            </p>
            <div className="cc-row">
              <button type="button" data-consent="necessary" onClick={() => choose('necessary')} className="cc-btn">Doar necesare</button>
              <button type="button" data-consent="all" onClick={() => choose('all')} className="cc-btn cc-accept">Accept toate</button>
            </div>
          </div>
        </div>
      )}
    </>
  )
}

// The persistent way back to the choice, in every site footer.
export function CookieSettingsLink({ label = 'Setări cookie', className = '' }) {
  return (
    <button type="button" onClick={openConsentSettings} className={`cc-link ${className}`}>
      {label}
    </button>
  )
}
