'use client'

import { useCallback, useEffect, useState } from 'react'
import { THEME_KEY, resolveTheme, readStored, writeStored } from '@/lib/landing-theme'

// Theme state for every page that wears the site header: auto by local hour,
// or an explicit pick shared with the landing through pj-landing-theme.
export default function useSiteTheme(rootRef) {
  const [themeMode, setThemeMode] = useState('auto')
  useEffect(() => {
    let m = readStored(THEME_KEY)
    if (m !== 'light' && m !== 'dark' && m !== 'auto') m = readStored('paianjen-theme') === 'light' ? 'light' : 'auto'
    setThemeMode(m)
  }, [])
  useEffect(() => {
    const t = resolveTheme(themeMode)
    rootRef.current?.setAttribute('data-lp-theme', t)
    document.documentElement.setAttribute('data-theme', t === 'light' ? 'light' : '')
  }, [themeMode, rootRef])
  const changeTheme = useCallback(next => { setThemeMode(next); writeStored(THEME_KEY, next) }, [])
  return [themeMode, changeTheme]
}
