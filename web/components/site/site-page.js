'use client'

import { useRef } from 'react'
import '@/app/landing.css'
import '@/components/site/site.css'
import SiteHeader from '@/components/site/site-header'
import MadeWith from '@/components/site/made-with'
import { CookieSettingsLink } from '@/components/cookie-consent'
import useSiteTheme from '@/lib/use-site-theme'
import { SITE_THEME_BOOT } from '@/lib/landing-theme'

// The frame for every page except the landing and /investigate: theme (auto
// by hour or the visitor's pick), the shared header, and the .lp tokens. A
// page renders only its own content inside; it never draws a header, logo or
// theme switch of its own. Children may be server components (/firma).
export default function SitePage({ tag, children, className = '' }) {
  const rootRef = useRef(null)
  const [themeMode, changeTheme] = useSiteTheme(rootRef)
  return (
    <div ref={rootRef} className={`lp site-page ${className}`} suppressHydrationWarning>
      <script dangerouslySetInnerHTML={{ __html: SITE_THEME_BOOT }} />
      <SiteHeader tag={tag} themeMode={themeMode} onThemeChange={changeTheme} />
      <main className="site-wrap site-main">{children}</main>
      <footer className="site-foot"><MadeWith /><CookieSettingsLink className="lp-link-dim text-[13px]" /></footer>
    </div>
  )
}
