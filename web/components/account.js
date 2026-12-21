'use client'

import { useEffect, useState } from 'react'
import { Bell, BellRing, Loader2, Mail, Sparkles, User, X } from 'lucide-react'

// The account as the investigation board sees it. One fetch of /api/me is
// shared by every component on the page; a failed fetch reads as signed out,
// never as an error, so the board keeps working when the account API is down.
let state = { loaded: false, user: null, pro: false }
let inflight = null
const listeners = new Set()

function publish(next) {
  state = next
  listeners.forEach(fn => fn(state))
}

export function refreshAccount() {
  inflight = fetch('/api/me', { cache: 'no-store' })
    .then(r => (r.ok ? r.json() : null))
    .then(j => publish({ loaded: true, user: j?.data?.user || null, pro: !!j?.data?.pro }))
    .catch(() => publish({ loaded: true, user: null, pro: false }))
  return inflight
}

export function isSignedIn() {
  return !!state.user
}

export function useAccount() {
  const [s, setS] = useState(state)
  useEffect(() => {
    listeners.add(setS)
    if (!state.loaded && !inflight) refreshAccount()
    return () => listeners.delete(setS)
  }, [])
  return s
}

// Sign-in requests and the upgrade prompt open from anywhere on the board
// (header, company card, Pro blur), so the dialog listens on one event.
const OPEN_EVENT = 'paianjen:account-dialog'

// `next` is where the sign-in link lands; default is the page it was asked
// from. The landing page sends Pro buyers to /cont, which has the plans.
export function openAccountDialog(reason = 'signin', next) {
  window.dispatchEvent(new CustomEvent(OPEN_EVENT, { detail: { reason, next } }))
}

export async function requestSignInLink(email, next) {
  const res = await fetch('/api/auth/request-link', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, next: next || currentPath() }),
  })
  const json = await res.json().catch(() => ({}))
  return { ok: res.ok, status: res.status, error: json.error }
}

function currentPath() {
  try { return window.location.pathname + window.location.search } catch { return '/investigate' }
}

async function redirectFrom(url, body) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {}),
  })
  const json = await res.json().catch(() => ({}))
  if (res.ok && json?.data?.url) {
    window.location.href = json.data.url
    return null
  }
  return json.error || 'Nu am putut deschide pagina de plată.'
}

export function startCheckout(plan = 'monthly') {
  return redirectFrom('/api/billing/checkout', { plan })
}

export function openBillingPortal() {
  return redirectFrom('/api/billing/portal')
}

export function AccountDialog() {
  const { user, pro } = useAccount()
  const [open, setOpen] = useState(false)
  const [reason, setReason] = useState('signin')
  const [next, setNext] = useState(null)
  const [email, setEmail] = useState('')
  const [status, setStatus] = useState(null) // null | 'loading' | 'sent' | 'error'
  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState(null)

  useEffect(() => {
    const onOpen = (e) => {
      setReason(e.detail?.reason || 'signin')
      setNext(e.detail?.next || null)
      setStatus(null)
      setMessage('')
      setOpen(true)
    }
    window.addEventListener(OPEN_EVENT, onOpen)
    return () => window.removeEventListener(OPEN_EVENT, onOpen)
  }, [])

  if (!open) return null

  const submit = async (e) => {
    e.preventDefault()
    const val = email.trim()
    if (!val) return
    setStatus('loading')
    try {
      const r = await requestSignInLink(val, next)
      if (r.ok) { setStatus('sent'); return }
      setStatus('error')
      setMessage(r.error || 'Eroare. Încearcă din nou.')
    } catch {
      setStatus('error')
      setMessage('Eroare de rețea. Încearcă din nou.')
    }
  }

  const checkout = async (plan) => {
    setBusy(plan)
    const err = await startCheckout(plan)
    setBusy(null)
    if (err) { setStatus('error'); setMessage(err) }
  }

  const title = user
    ? (pro ? 'Ești deja Pro' : 'Treci la Pro')
    : (reason === 'upgrade' ? 'Conectează-te ca să treci la Pro'
      : reason === 'watch' ? 'Conectează-te ca să monitorizezi firme'
        : 'Conectare')

  return (
    <div className="fixed inset-0 z-[85] flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm" onClick={() => setOpen(false)}>
      <div className="acc-dialog relative w-full max-w-sm rounded-2xl p-6" onClick={e => e.stopPropagation()}>
        <button onClick={() => setOpen(false)} className="acc-x absolute top-3 right-3" aria-label="Închide">
          <X size={16} />
        </button>
        <div className="mb-3 flex items-center gap-2">
          {user ? <Sparkles size={18} className="acc-ic" /> : <Mail size={18} className="acc-ic" />}
          <h2 className="acc-h text-base font-semibold">{title}</h2>
        </div>

        {!user && status !== 'sent' && (
          <>
            <p className="acc-dim mb-4 text-[13px] leading-relaxed">
              Contul e gratuit. Îți trimitem un link de conectare pe email, fără parolă.
            </p>
            <form onSubmit={submit} className="flex gap-2">
              <input type="email" required autoFocus placeholder="adresa@email.com" value={email}
                onChange={(e) => setEmail(e.target.value)}
                className="acc-input min-w-0 flex-1 rounded-lg px-3 py-2" />
              <button type="submit" disabled={status === 'loading'} className="lp-btn flex shrink-0 items-center rounded-lg px-4 py-2 text-sm">
                {status === 'loading' ? <Loader2 size={14} className="animate-spin" /> : 'Trimite linkul'}
              </button>
            </form>
          </>
        )}

        {!user && status === 'sent' && (
          <p className="acc-text text-sm leading-relaxed">
            Ți-am trimis linkul de conectare. Deschide-l din email și revii exact aici, conectat.
          </p>
        )}

        {user && !pro && (
          <>
            <p className="acc-dim mb-4 text-[13px] leading-relaxed">
              Pânza completă, verificarea TVA live și monitorizarea lunară a firmelor, cu email când se schimbă ceva.
            </p>
            <div className="grid grid-cols-1 gap-2">
              <button onClick={() => checkout('monthly')} disabled={!!busy} className="lp-btn flex items-center justify-center rounded-lg px-4 py-2.5 text-sm">
                {busy === 'monthly' ? <Loader2 size={14} className="animate-spin" /> : '15 EUR / lună primele 3 luni, apoi 29 EUR'}
              </button>
              <button onClick={() => checkout('annual')} disabled={!!busy} className="lp-btn-outline flex items-center justify-center rounded-lg px-4 py-2.5 text-sm">
                {busy === 'annual' ? <Loader2 size={14} className="animate-spin" /> : '290 EUR / an'}
              </button>
            </div>
            <p className="acc-dim mt-3 text-[11px]">Prețuri finale, nu se adaugă TVA. Anulezi oricând din contul tău.</p>
          </>
        )}

        {user && pro && (
          <p className="acc-text text-sm">Ai acces la toate funcțiile Pro.</p>
        )}

        {status === 'error' && <p className="acc-err mt-2 text-[12px]">{message}</p>}
      </div>
    </div>
  )
}

// "ion.popescu@..." -> "IP"; a single-word local part gives its first two letters.
function initialsFromEmail(email) {
  const parts = String(email || '').split('@')[0].split(/[._+-]+/).filter(Boolean)
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase()
  return (parts[0] || '?').slice(0, 2).toUpperCase()
}

// The header's only account control: a round avatar that opens /cont, which
// holds sign-in, the Pro plans, the billing portal and sign-out.
export function AccountMenu() {
  const { loaded, user, pro } = useAccount()

  if (!loaded) return <div className="h-[34px] w-[34px]" />

  const label = user ? `Contul meu${pro ? ' (Pro)' : ''}` : 'Intră în cont'
  return (
    <a href="/cont" className={`site-avatar${user ? '' : ' out'}${pro ? ' is-pro' : ''}`} aria-label={label} title={label}>
      {user ? initialsFromEmail(user.email) : <User size={15} />}
    </a>
  )
}

// Watch toggle on a company card. The list is fetched once per board and
// shared, so selecting another company does not refetch it.
let watchSet = null
let watchInflight = null
const watchListeners = new Set()

function loadWatches() {
  if (!watchInflight) {
    watchInflight = fetch('/api/watchlist', { cache: 'no-store' })
      .then(r => (r.ok ? r.json() : null))
      .then(j => { watchSet = new Set((j?.data?.items || []).map(i => Number(i.cui))) })
      .catch(() => { watchSet = new Set() })
      .finally(() => watchListeners.forEach(fn => fn(watchSet)))
  }
  return watchInflight
}

export function WatchButton({ cui, name, iconOnly = false }) {
  const { user, pro } = useAccount()
  const [set, setSet] = useState(watchSet)
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState('')

  useEffect(() => {
    watchListeners.add(setSet)
    if (user && pro && !watchSet) loadWatches()
    return () => watchListeners.delete(setSet)
  }, [user, pro])

  useEffect(() => { setNote('') }, [cui])

  const watching = !!(set && set.has(Number(cui)))

  const toggle = async () => {
    if (!user) { openAccountDialog('watch'); return }
    if (!pro) { openAccountDialog('upgrade'); return }
    setBusy(true)
    setNote('')
    try {
      const res = watching
        ? await fetch(`/api/watchlist?cui=${encodeURIComponent(cui)}`, { method: 'DELETE' })
        : await fetch('/api/watchlist', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ cui, name }),
        })
      const json = await res.json().catch(() => ({}))
      if (res.ok) {
        const next = new Set(watchSet || [])
        if (watching) next.delete(Number(cui)); else next.add(Number(cui))
        watchSet = next
        watchListeners.forEach(fn => fn(watchSet))
        setNote(watching ? 'Nu mai monitorizezi firma.' : 'Te anunțăm pe email dacă se schimbă ceva.')
      } else {
        setNote(json.error || 'Nu am putut salva. Încearcă din nou.')
      }
    } catch {
      setNote('Eroare de rețea. Încearcă din nou.')
    } finally {
      setBusy(false)
    }
  }

  if (iconOnly) {
    const label = watching ? 'Monitorizată lunar (apasă ca să oprești)' : `Monitorizează firma${pro ? '' : ' (Pro)'}`
    return (
      <div className="relative">
        <button type="button" onClick={toggle} disabled={busy} title={label} aria-label={label} aria-pressed={watching}
          className={`inv-icon-btn${watching ? ' on' : ''}`}>
          {busy ? <Loader2 size={16} className="animate-spin" /> : watching ? <BellRing size={16} /> : <Bell size={16} />}
          {!pro && <span className="pro" aria-hidden="true">PRO</span>}
        </button>
        {note && <p className="inv-icon-note" role="status">{note}</p>}
      </div>
    )
  }

  return (
    <div>
      <button onClick={toggle} disabled={busy}
        className={`flex w-full items-center justify-center gap-1.5 rounded-md border px-2.5 py-1.5 text-[11px] font-medium transition-colors ${watching
          ? 'border-[color:var(--lp-accent)] bg-[color:var(--lp-accent-soft)] text-[color:var(--lp-accent-ink)]'
          : 'border-[color:var(--lp-line-3)] text-[color:var(--lp-text)] hover:border-[color:var(--lp-accent)]'}`}>
        {busy ? <Loader2 size={12} className="animate-spin" /> : watching ? <BellRing size={12} /> : <Bell size={12} />}
        {watching ? 'Monitorizată lunar' : 'Monitorizează firma'}
        {!pro && <span className="ml-1 font-mono text-[8px] font-semibold tracking-[0.08em] border border-[color:var(--lp-accent)] text-[color:var(--lp-accent-ink)] rounded px-1 py-0.5">PRO</span>}
      </button>
      {note && <p className="mt-1 text-[11px] text-[color:var(--lp-dim)]">{note}</p>}
    </div>
  )
}
