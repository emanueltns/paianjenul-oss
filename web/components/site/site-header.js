'use client'

import LogoMark from '@/components/brand/logo-mark'
import LiveStats from '@/components/live-stats'
import ThemeToggle from '@/components/landing/theme-toggle'
import { AccountMenu, useAccount } from '@/components/account'
import { useProStatus } from '@/lib/investigate-client'

const THEME_LABELS = { auto: 'Temă automată (după oră)', light: 'Temă luminoasă', dark: 'Temă întunecată' }

// The one header for every page except the landing (which adds its own nav
// links and language switch around the same mark and row height). Signed-in
// or Pro visitors live in the tool, so onHome (a new search) replaces the
// link to the landing for them.
export default function SiteHeader({ tag, onHome, themeMode, onThemeChange }) {
  const { user } = useAccount()
  const isPro = useProStatus()
  const brand = (
    <>
      <LogoMark />
      <span>paianjenul<span className="tld">.ro</span></span>
      {tag && <span className="tag site-only-d">{tag}</span>}
    </>
  )
  return (
    <nav className="lp-nav site-nav">
      <div className="site-wrap site-nav-in lp-nav-row">
        {onHome && (user || isPro) ? (
          <button type="button" className="site-brand" onClick={onHome} aria-label="paianjenul.ro, căutare nouă">{brand}</button>
        ) : (
          <a href="/" className="site-brand" aria-label="paianjenul.ro, pagina principală">{brand}</a>
        )}
        <div className="lp-livestats site-livestats flex justify-center"><LiveStats /></div>
        <div className="site-nav-r">
          <ThemeToggle mode={themeMode} labels={THEME_LABELS} onChange={onThemeChange} />
          <AccountMenu />
        </div>
      </div>
    </nav>
  )
}
