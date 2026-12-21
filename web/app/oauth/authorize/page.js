'use client'

// OAuth consent for assistant access (task 730). Sign-in happens here with an
// emailed 6-digit code, not a link: the assistant waits for the redirect in
// this tab, and a link would open in the mail app, often on another device.
import { useCallback, useEffect, useRef, useState } from 'react'
import { Loader2, Mail, ShieldCheck, AlertTriangle } from 'lucide-react'
import '@/app/landing.css'
import '@/components/site/site.css'
import LogoMark from '@/components/brand/logo-mark'
import useSiteTheme from '@/lib/use-site-theme'
import { SITE_THEME_BOOT } from '@/lib/landing-theme'

// The site look without the site header: sign-in here is by emailed code in
// this tab, and the header's account button would offer a link sign-in.
const CARD = 'lp-glass rounded-2xl p-5 sm:p-6'
const INPUT = 'w-full min-w-0 rounded-xl border px-4 py-2.5 text-[16px] outline-none'
const INPUT_STYLE = { borderColor: 'var(--lp-line-3)', background: 'transparent', color: 'var(--lp-heading)' }
const BTN = 'lp-btn flex w-full items-center justify-center gap-2 rounded-lg px-4 h-11 text-[15px] disabled:opacity-60'
const BTN_OUT = 'lp-btn-outline flex w-full items-center justify-center gap-2 rounded-lg px-4 h-11 text-[15px] disabled:opacity-60'
const H = { color: 'var(--lp-heading)' }
const DIM = { color: 'var(--lp-dim)' }
const ERR = { color: 'var(--lp-accent-ink)' }

async function post(url, body) {
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  const json = await res.json().catch(() => ({}))
  return { ok: res.ok, status: res.status, json }
}

export default function AuthorizePage() {
  const [params, setParams] = useState(null)
  const [step, setStep] = useState('loading') // loading | error | email | code | consent | leaving
  const [info, setInfo] = useState(null)       // { clientName, redirectHost, email }
  const [error, setError] = useState(null)
  const [email, setEmail] = useState('')
  const [code, setCode] = useState('')
  const [requestId, setRequestId] = useState(null)
  const [busy, setBusy] = useState(false)
  const rootRef = useRef(null)
  useSiteTheme(rootRef)

  const check = useCallback(async (p) => {
    const { ok, json } = await post('/api/oauth/authorize', { params: p })
    if (!ok) {
      if (json.redirectTo) { setStep('leaving'); window.location.href = json.redirectTo; return }
      setError(json.error || 'Cererea de conectare nu este validă.')
      setStep('error')
      return
    }
    setInfo(json)
    setStep(json.email ? 'consent' : 'email')
  }, [])

  useEffect(() => {
    const p = Object.fromEntries(new URLSearchParams(window.location.search))
    setParams(p)
    check(p)
  }, [check])

  const sendCode = async (e) => {
    e.preventDefault()
    setBusy(true); setError(null)
    const { ok, json } = await post('/api/oauth/email-code', { email: email.trim() })
    setBusy(false)
    if (!ok) { setError(json.error || 'Nu am putut trimite codul.'); return }
    setRequestId(json.requestId)
    setStep('code')
  }

  const verifyCode = async (e) => {
    e.preventDefault()
    setBusy(true); setError(null)
    const { ok, json } = await post('/api/oauth/email-verify', { requestId, code: code.trim() })
    if (!ok) { setBusy(false); setError(json.error || 'Cod greșit.'); return }
    setBusy(false)
    setInfo(prev => ({ ...prev, email: json.email }))
    setStep('consent')
  }

  const decide = async (decision) => {
    setBusy(true); setError(null)
    const { ok, json } = await post('/api/oauth/authorize', { params, decision })
    if (!ok) {
      setBusy(false)
      if (json.redirectTo) { window.location.href = json.redirectTo; return }
      setError(json.error || 'Nu am putut finaliza conectarea.')
      return
    }
    setStep('leaving')
    window.location.href = json.redirectTo
  }

  const app = info?.clientName || 'Aplicația'

  return (
    <div ref={rootRef} className="lp site-page flex items-start sm:items-center justify-center px-4 py-10" suppressHydrationWarning>
      <script dangerouslySetInnerHTML={{ __html: SITE_THEME_BOOT }} />
      <main className="w-full max-w-md space-y-4">
        <a href="/" className="site-brand site-brand-solo mx-auto w-fit" aria-label="paianjenul.ro"><LogoMark /><span>paianjenul<span className="tld">.ro</span></span></a>

        {step === 'loading' && (
          <div className="flex items-center justify-center gap-2 text-sm" style={DIM}>
            <Loader2 size={16} className="animate-spin" /> Se verifică cererea…
          </div>
        )}

        {step === 'error' && (
          <section className={CARD}>
            <div className="flex items-start gap-3">
              <AlertTriangle size={18} className="mt-0.5 shrink-0" style={ERR} />
              <div>
                <h1 className="text-lg font-semibold" style={H}>Nu putem conecta aplicația</h1>
                <p className="mt-2 text-sm" style={DIM}>{error}</p>
              </div>
            </div>
          </section>
        )}

        {(step === 'email' || step === 'code') && (
          <section className={CARD}>
            <h1 className="text-xl font-semibold" style={H}>Conectează {app} la Paianjenul</h1>
            <p className="mt-2 text-sm" style={DIM}>
              Intră în contul tău (sau creează-l, e gratuit). Primești un cod de 6 cifre pe email.
            </p>
            {step === 'email' ? (
              <form onSubmit={sendCode} className="mt-5 space-y-3">
                <input type="email" required autoFocus value={email} onChange={e => setEmail(e.target.value)}
                  placeholder="adresa@firma.ro" className={INPUT} style={INPUT_STYLE} />
                <button type="submit" disabled={busy} className={BTN}>
                  {busy ? <Loader2 size={16} className="animate-spin" /> : <Mail size={16} />}
                  Trimite codul
                </button>
              </form>
            ) : (
              <form onSubmit={verifyCode} className="mt-5 space-y-3">
                <p className="text-sm" style={DIM}>Codul a plecat spre <strong>{email.trim()}</strong>. Verifică și folderul spam.</p>
                <input inputMode="numeric" autoComplete="one-time-code" required autoFocus value={code}
                  onChange={e => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                  placeholder="123456" className={`${INPUT} text-center text-lg tracking-[0.4em]`} style={INPUT_STYLE} />
                <button type="submit" disabled={busy || code.length !== 6} className={BTN}>
                  {busy && <Loader2 size={16} className="animate-spin" />}
                  Confirmă codul
                </button>
                <button type="button" onClick={() => { setStep('email'); setCode(''); setError(null) }}
                  className="w-full text-xs underline-offset-2 hover:underline" style={DIM}>Altă adresă sau cod nou</button>
              </form>
            )}
            {error && <p className="mt-3 text-sm" style={ERR}>{error}</p>}
          </section>
        )}

        {step === 'consent' && (
          <section className={CARD}>
            <div className="flex items-center gap-2">
              <ShieldCheck size={18} style={{ color: 'var(--lp-accent)' }} />
              <h1 className="text-xl font-semibold" style={H}>Permiți accesul?</h1>
            </div>
            <p className="mt-3 text-sm">
              <strong style={H}>{app}</strong> vrea să caute firme în numele contului <strong className="break-all" style={H}>{info?.email}</strong>.
            </p>
            <ul className="mt-4 space-y-1.5 text-sm list-disc pl-5" style={DIM}>
              <li>poate căuta firme, citi fișa, bilanțurile și verificarea TVA;</li>
              <li>folosește verificările zilnice ale contului tău (5 firme pe zi pe planul gratuit);</li>
              <li>nu poate modifica nimic și nu vede datele tale de plată.</li>
            </ul>
            <p className="mt-4 text-xs" style={DIM}>
              După confirmare te întorci la <strong style={H}>{info?.redirectHost}</strong>.
              Poți revoca oricând accesul din <a href="/cont" className="underline underline-offset-2" style={{ color: 'var(--lp-accent-ink)' }}>contul tău</a>.
            </p>
            <div className="mt-5 flex flex-col-reverse sm:flex-row gap-3">
              <button type="button" disabled={busy} onClick={() => decide('deny')} className={`${BTN_OUT} sm:flex-1`}>Refuz</button>
              <button type="button" disabled={busy} onClick={() => decide('allow')} className={`${BTN} sm:flex-1`}>
                {busy && <Loader2 size={16} className="animate-spin" />}
                Permite
              </button>
            </div>
            {error && <p className="mt-3 text-sm" style={ERR}>{error}</p>}
          </section>
        )}

        {step === 'leaving' && (
          <div className="flex items-center justify-center gap-2 text-sm" style={DIM}>
            <Loader2 size={16} className="animate-spin" /> Te întorci la aplicație…
          </div>
        )}
      </main>
    </div>
  )
}
