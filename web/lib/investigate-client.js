'use client'

// Shared by /investigate and its card components (task 747). The Pro
// entitlement singleton lives here and nowhere else, so every block reads
// the same verified answer.
import { useState, useEffect } from 'react'
import { getVid } from '@/lib/consent'
import { assessRisk } from '@/lib/risk-analysis'
import { pastLimit } from '@/lib/past-limit'

// ONRC files some sole traders under their 13-digit CNP instead of a CUI.
// A CNP is a personal ID: the page says one exists but never prints it.
export const displayCui = (cui) => (String(cui ?? '').length > 10 ? 'CNP ascuns' : `CUI ${cui}`)

// People results carry each firm's ONRC status; PFAs found through the
// company search carry statusLabel too. Without a status, fall back to the
// name, where ONRC sometimes appends RADIAT.
export const isActiveCompany = (c) => (c.statusLabel
  ? /func/i.test(c.statusLabel)
  : !(c.companyName || c.name || '').toUpperCase().includes('RADIAT'))

export const ACTIVE_ONLY_KEY = 'paianjenul.activeOnly'
export const SKIP_PROXIES_KEY = 'paianjenul.skipProxies'

export const track = (payload) => {
  try {
    // Mirror every first-party event into Umami under a flat name, so the
    // dashboard shows funnels while Mongo keeps the full payload for /admin.
    try {
      const name = payload.type === 'search' ? `search-${payload.mode || 'company'}`
        : payload.type === 'search_advanced' ? 'search-advanced'
        : payload.type === 'company_view' ? 'company-view'
        : payload.type === 'ui' ? `click-${payload.section}` : null
      if (name && window.umami) window.umami.track(name)
    } catch {}
    // The visitor id is the one LiveStats sends, so tracking and
    // new-vs-returning agree on who a visitor is. Without analytics consent
    // it is null and the event is counted with no id at all.
    fetch('/api/track', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...payload, vid: getVid() }),
    }).catch(() => {})
  } catch {}
}

export const formatNumber = (num) => {
  if (num == null) return 'N/A'
  const abs = Math.abs(num)
  if (abs >= 1e9) return (num / 1e9).toFixed(1) + ' mld'
  if (abs >= 1e6) return (num / 1e6).toFixed(1) + ' mil'
  if (abs >= 1e3) return (num / 1e3).toFixed(0) + 'K'
  return num.toLocaleString('ro-RO')
}

export const formatCurrency = (num) => {
  if (num == null) return 'N/A'
  return new Intl.NumberFormat('ro-RO').format(num) + ' RON'
}

// Pro entitlement. /api/pro/verify answers for both sources since task 540:
// the subscription on the signed-in account (session cookie, sent
// automatically on a same-origin fetch) and the owner's comp keys, which
// reach the client once via ?pro=KEY and are stored locally. This module
// block stays the single place the entitlement gets read from.
export const PRO_KEY_STORAGE = 'paianjen-pro-key'
let proVerified = null
const proListeners = new Set()

export function getProKey() {
  if (typeof window === 'undefined') return null
  try { return window.localStorage.getItem(PRO_KEY_STORAGE) } catch { return null }
}

export function proHeaders() {
  const key = getProKey()
  return key ? { 'X-Pro-Key': key } : {}
}

// Every ANAF call goes through here so pro requests carry the key and get
// the higher server-side rate ceiling.
// The edge caches company and search responses for up to a day, so these URLs
// carry a version parameter that the API ignores. pk=1: people carry personKey
// (2026-10-08). pk=2: sole traders carry a PF token, never a CNP (2026-10-09);
// a response cached before that still holds the raw number.
const VERSIONED_PATHS = /^\/api\/anaf\/(company\/|search)/
export function anafFetch(url, opts = {}) {
  if (VERSIONED_PATHS.test(url)) url += (url.includes('?') ? '&' : '?') + 'pk=2'
  return fetch(url, { ...opts, headers: { ...(opts.headers || {}), ...proHeaders() } })
}

export function captureProKeyFromUrl() {
  if (typeof window === 'undefined') return
  const params = new URLSearchParams(window.location.search)
  const key = params.get('pro')
  if (!key) return
  try { window.localStorage.setItem(PRO_KEY_STORAGE, key) } catch {}
  proVerified = null
  params.delete('pro')
  const qs = params.toString()
  window.history.replaceState(null, '', window.location.pathname + (qs ? `?${qs}` : ''))
}

export async function verifyProOnce() {
  if (proVerified !== null) return proVerified
  // A 429, a server error or a dropped connection says nothing about the
  // plan, so it answers Free for now and is not remembered: the next call
  // asks again instead of locking a subscriber out for the page's life.
  try {
    const res = await fetch('/api/pro/verify', { headers: proHeaders() })
    if (!res.ok) return false
    const json = await res.json()
    proVerified = !!json?.data?.pro
  } catch {
    return false
  }
  proListeners.forEach(fn => fn(proVerified))
  return proVerified
}

export function useProStatus() {
  const [isPro, setIsPro] = useState(proVerified === true)
  useEffect(() => {
    captureProKeyFromUrl()
    proListeners.add(setIsPro)
    verifyProOnce().then(setIsPro)
    return () => proListeners.delete(setIsPro)
  }, [])
  return isPro
}

// One company's yearly ANAF figures, oldest first: turnover (I13), net profit
// (I18), net loss (I19), average staff (I20). Empty when ANAF has none: the
// data server answers that as success with no years, and answers 404 for a
// firm it keeps no figures for (a sole trader filed under a CNP, a firm
// removed on request). Any other failed read throws, so an outage never reads
// as "no figures". `wait` (lib/past-limit.js) decides whether a throttled
// answer is waited out first.
export async function fetchFinancialYears(cui, wait = async () => false) {
  const res = await pastLimit(() => anafFetch(`/api/anaf/company/${cui}/financials`), wait)
  if (res.status === 404) return []
  const result = await res.json()
  if (!res.ok || !result.success || !Array.isArray(result.data)) throw new Error(`figures read failed (${res.status})`)
  return result.data.map(y => {
    const g = (c) => y.indicators?.find(i => i.code === c)?.value || 0
    return { year: y.year, revenue: g('I13'), profit: g('I18'), loss: g('I19'), employees: g('I20'), caen: y.caen ?? null, caenName: y.caenName || null }
  }).sort((a, b) => a.year - b.year)
}

// One firm's risk analysis. The data server answers it (risk.py: the
// register, ANAF, the courts and the firm's own industry). When that answer
// is missing (flag risk-v2 off, an older data server, a server error) the
// rules run here on the yearly filings alone. Errors come back as { error }.
export async function fetchRisk(cui) {
  const ask = async (what) => {
    const res = await anafFetch(`/api/anaf/company/${cui}/${what}`)
    return res.status === 429 ? { busy: true } : res.json().catch(() => null)
  }
  const answer = await ask('risk')
  if (answer?.busy) return { error: 'busy' }
  if (answer?.success) return answer.data
  const filings = await ask('financials')
  if (filings?.busy) return { error: 'busy' }
  return filings?.success ? assessRisk(filings.data) : { error: 'failed' }
}

// ONRC status labels vary in casing and diacritics ("In functiune" /
// "În funcțiune"). Struck-off firms read red, anything else that is not
// active (seizure, suspension, insolvency) reads as a warning.
export const statusKind = (label) => {
  const l = (label || '').toLowerCase()
  if (!l) return 'neutral'
  if (l.includes('func')) return 'ok'
  if (l.includes('radiat') || l.includes('dizolv')) return 'bad'
  return 'warn'
}

export const statusShort = (label) => {
  const l = (label || '').toLowerCase()
  if (!l) return 'Necunoscut'
  if (l.includes('func')) return 'Activă'
  if (l.includes('radiat')) return 'Radiată'
  if (l.includes('dizolv')) return 'Dizolvată'
  if (l.includes('sechestru')) return 'Sechestru'
  if (l.includes('suspend')) return 'Suspendare'
  if (l.includes('ntrerupere')) return 'Întrerupere'
  if (l.includes('insolv')) return 'Insolvență'
  return 'Atenție'
}

// A CUI is at most 10 digits; ONRC files some sole traders under a 13-digit
// CNP. Only a real CUI may reach a URL, a title or a public-page link.
export const isPublicCui = (cui) => /^\d{2,10}$/.test(String(cui ?? ''))

// A company id as the API sends it: a CUI number, or for a sole trader filed
// under a CNP an opaque token ("PF" + 16 chars) that only the API can resolve.
export const companyId = (v) => {
  const s = String(v ?? '').trim()
  if (/^\d{1,10}$/.test(s)) return Number(s) || null
  return /^PF[A-Z2-7]{16}$/.test(s) ? s : null
}

export const initials = (name) => (name || '?').replace(/[^A-Za-zĂÂÎȘȚŞŢăâîșțşţ ]/g, ' ').trim()
  .split(/\s+/).filter(Boolean).slice(0, 2).map(w => w[0].toUpperCase()).join('') || '?'

// Birth locality only tells namesakes apart (privacy notice, 7b), so a person
// shows it only beside another person of the same name in the same list.
const nameWords = (n) => (n || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
  .split(/[^a-z0-9]+/).filter(Boolean).sort().join(' ')
export const hasNamesake = (person, list) => list.some(p => p !== person && nameWords(p.name) === nameWords(person.name))
