'use client'

import { useState } from 'react'
import { Mail, Loader2, X } from 'lucide-react'
import { consentText } from '@/lib/newsletter-consent'

// Free-account gate: once the free company views are spent, loading a NEW
// company stops here until the visitor leaves an email, which creates a free
// account and mails its sign-in link. Dismissible so the
// graph already on screen stays usable, but the next new-company load
// reopens it. A server failure unlocks anyway: our outage must never lock
// a visitor out.
//
// The newsletter is a separate choice: only the unticked box below adds the
// address to it, never the account itself.
const NEWSLETTER_TEXT = consentText('email-gate')

export default function EmailGate({ open, freeViews, onUnlock, onDismiss }) {
  const [email, setEmail] = useState('')
  const [newsletter, setNewsletter] = useState(false)
  const [status, setStatus] = useState(null) // null | 'loading' | 'error'
  const [message, setMessage] = useState('')

  if (!open) return null

  const submit = async (e) => {
    e.preventDefault()
    const val = email.trim()
    if (!val) return
    setStatus('loading')
    try {
      // The email becomes a free account (sign-in link back to this exact
      // page), and joins the newsletter only when the box is ticked.
      const [res] = await Promise.all([
        fetch('/api/auth/request-link', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: val, next: window.location.pathname + window.location.search }),
        }),
        newsletter && fetch('/api/subscribe', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: val, source: 'email-gate', newsletter: true, consentText: NEWSLETTER_TEXT }),
        }).catch(() => null),
      ])
      // 4xx = the visitor's input is wrong (invalid email): show it.
      // 5xx or network failure = OUR problem: unlock anyway.
      if (res.ok || res.status >= 500) {
        if (res.ok && typeof umami !== 'undefined') umami.track('email-gate-signup')
        onUnlock(val)
        return
      }
      const data = await res.json().catch(() => ({}))
      setStatus('error')
      setMessage(data.error || 'Eroare. Încearcă din nou.')
    } catch {
      onUnlock(val)
    }
  }

  return (
    <div className="fixed inset-0 z-[80] flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm">
      <div className="relative w-full max-w-sm rounded-2xl border border-gold-soft bg-slate-900/95 p-6 shadow-2xl">
        <button onClick={onDismiss} className="absolute top-3 right-3 text-slate-500 hover:text-slate-300" aria-label="Închide">
          <X size={16} />
        </button>
        <div className="mb-3 flex items-center gap-2">
          <Mail size={18} className="text-gold" />
          <h2 className="text-base font-semibold text-slate-100">Creează-ți contul gratuit</h2>
        </div>
        <p className="mb-4 text-xs leading-relaxed text-slate-400">
          Ai folosit cele {freeViews} vizualizări gratuite de firme. Lasă-ți
          emailul și explorezi în continuare gratuit, fără limită. Îți trimitem
          și un link de conectare la contul tău, fără parolă.
        </p>
        <form onSubmit={submit} className="flex gap-2">
          <input
            type="email"
            required
            autoFocus
            placeholder="adresa@email.com"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            className="min-w-0 flex-1 rounded-lg border border-slate-700/60 bg-slate-800/60 px-3 py-2 text-sm text-slate-200 placeholder:text-slate-600 focus:border-gold focus:outline-none"
          />
          <button
            type="submit"
            disabled={status === 'loading'}
            className="btn-gold flex shrink-0 items-center rounded-lg px-4 py-2 text-sm font-medium"
          >
            {status === 'loading' ? <Loader2 size={14} className="animate-spin" /> : 'Continuă'}
          </button>
        </form>
        <label className="mt-3 flex cursor-pointer items-start gap-2 text-[11px] leading-snug text-slate-400">
          <input
            type="checkbox"
            checked={newsletter}
            onChange={(e) => setNewsletter(e.target.checked)}
            className="mt-[2px] shrink-0 accent-[color:var(--gold)]"
          />
          <span>{NEWSLETTER_TEXT}</span>
        </label>
        {status === 'error' && <p className="mt-2 text-[11px] text-red-400">{message}</p>}
        <p className="mt-3 text-[10px] text-slate-600">
          Emailul e folosit pentru contul tău și pentru linkul de conectare.
        </p>
      </div>
    </div>
  )
}
