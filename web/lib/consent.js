// The cookie choice, read by everything that may only run with it: Umami and
// the persistent visitor id (report item B7). Umami sets no cookie, but it
// still reads the device and sends the visit off the page, so it waits for
// "Accept toate".
//
// Stored values are 'all' and 'necessary'. Choices made before 2026-10-26
// were saved as 'granted' and 'denied' and are read as the same thing.
export const CONSENT_KEY = 'paianjenul_cookie_consent'
export const VID_KEY = 'paianjen-vid'
export const SID_KEY = 'paianjen-sid'

const CHANGE_EVENT = 'paianjen-consent-change'
const OPEN_EVENT = 'paianjen-consent-open'

export function readConsent() {
  try {
    const v = localStorage.getItem(CONSENT_KEY)
    if (v === 'all' || v === 'granted') return 'all'
    if (v === 'necessary' || v === 'denied') return 'necessary'
  } catch {}
  return null
}

export const analyticsAllowed = () => readConsent() === 'all'

// Anything short of 'all' also drops the ids the analytics used, so a
// withdrawal leaves nothing behind in this browser.
export function saveConsent(choice) {
  try {
    localStorage.setItem(CONSENT_KEY, choice)
    if (choice !== 'all') {
      localStorage.removeItem(VID_KEY)
      sessionStorage.removeItem(SID_KEY)
    }
  } catch {}
  window.dispatchEvent(new CustomEvent(CHANGE_EVENT, { detail: choice }))
}

export function onConsentChange(fn) {
  const handler = (e) => fn(e.detail)
  window.addEventListener(CHANGE_EVENT, handler)
  return () => window.removeEventListener(CHANGE_EVENT, handler)
}

// The "Setări cookie" links in the footers reopen the bar from anywhere.
export const openConsentSettings = () => window.dispatchEvent(new Event(OPEN_EVENT))

export function onConsentOpen(fn) {
  window.addEventListener(OPEN_EVENT, fn)
  return () => window.removeEventListener(OPEN_EVENT, fn)
}

// GA's cookies, left in browsers from before the site dropped GA on
// 2026-10-27, on every domain form it may have used, for a withdrawal.
export function clearAnalyticsCookies() {
  const host = window.location.hostname
  const domains = ['', host, `.${host}`, `.${host.replace(/^www\./, '')}`]
  document.cookie.split(';')
    .map(c => c.split('=')[0].trim())
    .filter(name => name.startsWith('_ga') || name === '_gid')
    .forEach(name => domains.forEach(d => {
      document.cookie = `${name}=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/${d ? `; domain=${d}` : ''}`
    }))
}

// The persistent anonymous visitor id behind new-vs-returning in /admin.
// Created only with analytics consent; null without it.
export function getVid() {
  if (!analyticsAllowed()) return null
  try {
    let vid = localStorage.getItem(VID_KEY)
    if (!vid) { vid = crypto.randomUUID(); localStorage.setItem(VID_KEY, vid) }
    return vid
  } catch { return null }
}
