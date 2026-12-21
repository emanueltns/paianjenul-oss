'use client'

import { TERMS_URL } from '@/lib/legal-links'
import { useCallback, useEffect, useState } from 'react'
import SitePage from '@/components/site/site-page'
import AssistantAccess from '@/components/assistant-access'
import AccountDeletion from '@/components/account-deletion'
import Withdrawal from '@/components/withdrawal'
import {
  Loader2, Mail, CheckCircle2, AlertTriangle, Bell, Trash2,
  CreditCard, LogOut,
} from 'lucide-react'
import '@/components/investigate/investigate.css'
import './cont.css'

function formatDate(value) {
  if (!value) return null
  try {
    return new Date(value).toLocaleDateString('ro-RO', { day: 'numeric', month: 'long', year: 'numeric' })
  } catch {
    return null
  }
}

// Stripe's raw subscription status, in the words the account page uses.
const STATUS_LABEL = {
  active: 'activ',
  trialing: 'perioadă de probă',
  past_due: 'plată restantă',
  unpaid: 'neplătit',
  canceled: 'anulat',
}

export default function ContPage() {
  const [loading, setLoading] = useState(true)
  const [account, setAccount] = useState(null)      // { pro, source, user }
  const [notice, setNotice] = useState(null)        // { kind: 'ok' | 'error', text }

  // Sign-in form
  const [email, setEmail] = useState('')
  const [signinState, setSigninState] = useState(null) // 'loading' | 'sent'

  // Watchlist
  const [watches, setWatches] = useState([])
  const [watchCui, setWatchCui] = useState('')
  const [watchBusy, setWatchBusy] = useState(false)
  const [billingBusy, setBillingBusy] = useState(null) // 'monthly' | 'annual' | 'portal'

  const loadWatches = useCallback(async () => {
    const res = await fetch('/api/watchlist')
    if (!res.ok) return
    const json = await res.json().catch(() => null)
    setWatches(json?.data?.items || [])
  }, [])

  const loadAccount = useCallback(async () => {
    try {
      const res = await fetch('/api/me')
      const json = await res.json().catch(() => null)
      setAccount(json?.data || null)
      if (json?.data?.user) await loadWatches()
    } finally {
      setLoading(false)
    }
  }, [loadWatches])

  useEffect(() => {
    loadAccount()
    // Stripe sends the buyer back here; the entitlement itself arrives by
    // webhook, so the banner says "in a few seconds" rather than claiming Pro
    // is already on.
    const params = new URLSearchParams(window.location.search)
    if (params.get('checkout') === 'success') {
      setNotice({ kind: 'ok', text: 'Plata a fost înregistrată. Contul devine Pro în câteva secunde.' })
      setTimeout(loadAccount, 4000)
    } else if (params.get('checkout') === 'cancelled') {
      setNotice({ kind: 'error', text: 'Plata a fost anulată. Nu ți s-a reținut nimic.' })
    }
    if (params.get('checkout')) window.history.replaceState(null, '', '/cont')
  }, [loadAccount])

  const requestLink = async (e) => {
    e.preventDefault()
    const value = email.trim()
    if (!value) return
    setSigninState('loading')
    setNotice(null)
    try {
      const res = await fetch('/api/auth/request-link', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: value, next: '/cont' }),
      })
      const json = await res.json().catch(() => ({}))
      if (!res.ok) {
        setSigninState(null)
        setNotice({ kind: 'error', text: json.error || 'Eroare. Încearcă din nou.' })
        return
      }
      setSigninState('sent')
    } catch {
      setSigninState(null)
      setNotice({ kind: 'error', text: 'Eroare de rețea. Încearcă din nou.' })
    }
  }

  const startCheckout = async (plan) => {
    setBillingBusy(plan)
    setNotice(null)
    try {
      const res = await fetch('/api/billing/checkout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ plan }),
      })
      const json = await res.json().catch(() => ({}))
      if (res.ok && json?.data?.url) {
        window.location.href = json.data.url
        return
      }
      setNotice({ kind: 'error', text: json.error || 'Nu am putut deschide plata.' })
    } catch {
      setNotice({ kind: 'error', text: 'Eroare de rețea. Încearcă din nou.' })
    } finally {
      setBillingBusy(null)
    }
  }

  const openPortal = async () => {
    setBillingBusy('portal')
    setNotice(null)
    try {
      const res = await fetch('/api/billing/portal', { method: 'POST' })
      const json = await res.json().catch(() => ({}))
      if (res.ok && json?.data?.url) {
        window.location.href = json.data.url
        return
      }
      setNotice({ kind: 'error', text: json.error || 'Nu am putut deschide portalul de facturare.' })
    } catch {
      setNotice({ kind: 'error', text: 'Eroare de rețea. Încearcă din nou.' })
    } finally {
      setBillingBusy(null)
    }
  }

  const signOut = async () => {
    await fetch('/api/auth/signout', { method: 'POST' })
    setAccount(null)
    setWatches([])
    setSigninState(null)
    setNotice({ kind: 'ok', text: 'Te-ai deconectat.' })
  }

  const addWatch = async (e) => {
    e.preventDefault()
    const cui = watchCui.trim()
    if (!cui) return
    setWatchBusy(true)
    setNotice(null)
    try {
      const res = await fetch('/api/watchlist', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cui }),
      })
      const json = await res.json().catch(() => ({}))
      if (!res.ok) {
        setNotice({ kind: 'error', text: json.error || 'Nu am putut adăuga firma.' })
        return
      }
      setWatchCui('')
      setNotice({ kind: 'ok', text: json.message })
      await loadWatches()
    } finally {
      setWatchBusy(false)
    }
  }

  // The cancellation reaches the account by webhook, so the page reloads it
  // a moment later rather than flipping Pro off itself.
  const withdrawn = ({ message }) => {
    setNotice({ kind: 'ok', text: message || 'Te-ai retras din contract.' })
    window.scrollTo({ top: 0, behavior: 'smooth' })
    setTimeout(loadAccount, 4000)
  }

  const accountDeleted = ({ ref }) => {
    setAccount(null)
    setWatches([])
    setSigninState(null)
    setNotice({ kind: 'ok', text: `Contul a fost șters.${ref ? ` Referința ștergerii: ${ref}.` : ''}` })
    window.scrollTo({ top: 0, behavior: 'smooth' })
  }

  const removeWatch = async (cui) => {
    await fetch(`/api/watchlist?cui=${encodeURIComponent(cui)}`, { method: 'DELETE' })
    await loadWatches()
  }

  const user = account?.user
  const isPro = !!account?.pro

  return (
    <SitePage tag="CONTUL MEU">
      <div className="inv ct">
        <div className="ct-head">
          <h1>Contul meu</h1>
          <p>Abonamentul Pro, facturarea și firmele pe care le monitorizezi.</p>
        </div>

        {notice && (
          <div className={`ct-note ${notice.kind === 'ok' ? 'ok' : 'bad'}`} role="status">
            {notice.text}
          </div>
        )}

        {loading && (
          <div className="ct-loading">
            <Loader2 size={16} className="animate-spin" /> Se încarcă…
          </div>
        )}

        {!loading && !user && (
          <section className="lp-glass inv-card ct-card">
            <h2>Intră în cont</h2>
            <p className="ct-text">
              Fără parolă: scrie-ți adresa și îți trimitem un link de conectare, valabil 15 minute.
            </p>
            {signinState === 'sent' ? (
              <div className="ct-note ok">
                <CheckCircle2 size={18} />
                <p>
                  Ți-am trimis linkul pe <strong>{email.trim()}</strong>. Verifică și folderul spam.
                </p>
              </div>
            ) : (
              <form onSubmit={requestLink} className="ct-form">
                <input
                  type="email"
                  required
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="adresa@firma.ro"
                  aria-label="Adresa de email"
                  className="ct-input"
                />
                <button type="submit" disabled={signinState === 'loading'} className="lp-btn inv-btn">
                  {signinState === 'loading'
                    ? <Loader2 size={16} className="animate-spin" />
                    : <Mail size={16} />}
                  Trimite linkul
                </button>
              </form>
            )}
          </section>
        )}

        {!loading && !user && (
          <section className="lp-glass inv-card ct-card">
            <div className="ct-row">
              <h2>Abonament Pro</h2>
              <span className="inv-pill neutral"><i aria-hidden="true" />Pro</span>
            </div>
            <p className="ct-text">
              Pro deblochează pânza completă, verificarea TVA live
              și monitorizarea lunară a firmelor.
            </p>
            <p className="price ct-price">15 EUR<span> / lună</span></p>
            <p className="ct-small">
              primele 3 luni, apoi <strong className="ct-strong">29 EUR / lună</strong>, sau 290 EUR / an.
              Intră în cont mai sus ca să activezi Pro. <a href="/pro">Vezi ce include →</a>
            </p>
          </section>
        )}

        {!loading && user && (
          <>
            {user.paymentFailedAt && (
              <div className="ct-note bad">
                <AlertTriangle size={18} />
                <div>
                  <p><b>Plata nu a reușit</b></p>
                  <p className="sub">
                    Actualizează cardul din portalul de facturare ca să nu pierzi accesul Pro.
                  </p>
                </div>
              </div>
            )}

            <section className="lp-glass inv-card ct-card">
              <div className="ct-row">
                <div className="min-w-0">
                  <h2>Abonament</h2>
                  <p className="ct-email">{user.email}</p>
                </div>
                <span className={`inv-pill ${isPro ? 'ok' : 'neutral'}`}>
                  <i aria-hidden="true" />{isPro ? 'Pro' : 'Gratuit'}
                </span>
              </div>

              {isPro ? (
                <>
                  <dl className="ct-dl">
                    <div>
                      <dt className="inv-kicker">Stare</dt>
                      <dd>{STATUS_LABEL[user.subscriptionStatus] || 'activ'}</dd>
                    </div>
                    {formatDate(user.cancelAt) ? (
                      <div>
                        <dt className="inv-kicker">Pro activ până la</dt>
                        <dd>{formatDate(user.cancelAt)}</dd>
                      </div>
                    ) : formatDate(user.currentPeriodEnd) && (
                      <div>
                        <dt className="inv-kicker">Următoarea reînnoire</dt>
                        <dd>{formatDate(user.currentPeriodEnd)}</dd>
                      </div>
                    )}
                  </dl>
                  {user.hasBilling && (
                    <button type="button" onClick={openPortal} disabled={billingBusy === 'portal'}
                      className="lp-btn-outline inv-btn self-start">
                      {billingBusy === 'portal'
                        ? <Loader2 size={16} className="animate-spin" />
                        : <CreditCard size={16} />}
                      {user.cancelAt ? 'Reactivează abonamentul' : 'Administrează abonamentul'}
                    </button>
                  )}
                  {user.cancelAt && (
                    <p className="ct-text">
                      Abonamentul este anulat și nu se mai reînnoiește. Îl poți reactiva oricând până atunci.
                    </p>
                  )}
                  <p className="ct-small">
                    Anularea, schimbarea cardului și facturile se fac în portalul Stripe.
                  </p>
                </>
              ) : (
                <>
                  <p className="ct-text">
                    Pro deblochează pânza completă, verificarea TVA live
                    și monitorizarea lunară a firmelor.
                  </p>
                  <div className="ct-plans">
                    <div className="ct-plan main">
                      <p className="price">15 EUR<span> / lună</span></p>
                      {/* Romanian consumer law requires the step-up to be visible
                          before the card is entered, not only in the terms. */}
                      <p className="ct-small">
                        primele 3 luni, apoi <strong className="ct-strong">29 EUR / lună</strong>. Se reînnoiește automat, anulezi oricând.
                      </p>
                      <button type="button" onClick={() => startCheckout('monthly')} disabled={billingBusy === 'monthly'}
                        className="lp-btn inv-btn">
                        {billingBusy === 'monthly' && <Loader2 size={16} className="animate-spin" />}
                        Începe cu Pro
                      </button>
                    </div>
                    <div className="ct-plan">
                      <p className="price">290 EUR<span> / an</span></p>
                      <p className="ct-small">
                        echivalent <strong className="ct-strong">24 EUR / lună</strong>. Se reînnoiește automat, anulezi oricând.
                      </p>
                      <button type="button" onClick={() => startCheckout('annual')} disabled={billingBusy === 'annual'}
                        className="lp-btn-outline inv-btn">
                        {billingBusy === 'annual' && <Loader2 size={16} className="animate-spin" />}
                        Plătește anual
                      </button>
                    </div>
                  </div>
                  <p className="ct-small">
                    Continuând, accepți <a href={TERMS_URL}>termenii</a>.
                    Ai 14 zile de la prima plată să te retragi, cu banii înapoi integral.
                  </p>
                </>
              )}
            </section>

            {user.hasBilling && <Withdrawal email={user.email} onWithdrawn={withdrawn} />}

            <section className="lp-glass inv-card ct-card">
              <div className="ct-title">
                <Bell size={18} />
                <h2>Firme monitorizate</h2>
              </div>
              <p className="ct-text">
                O dată pe lună, după ce intră noul export din registrul comerțului, comparăm fiecare
                firmă cu luna trecută. Dacă se schimbă starea, sediul, denumirea sau administratorii,
                primești un email.
              </p>

              {isPro ? (
                <form onSubmit={addWatch} className="ct-form">
                  <input
                    inputMode="numeric"
                    value={watchCui}
                    onChange={(e) => setWatchCui(e.target.value)}
                    placeholder="CUI, de exemplu 2816464"
                    aria-label="CUI"
                    className="ct-input"
                  />
                  <button type="submit" disabled={watchBusy} className="lp-btn inv-btn">
                    {watchBusy && <Loader2 size={16} className="animate-spin" />}
                    Monitorizează
                  </button>
                </form>
              ) : (
                <p className="ct-note accent">
                  Monitorizarea este inclusă în abonamentul Pro.
                </p>
              )}

              {watches.length > 0 && (
                <ul className="ct-list">
                  {watches.map((w) => (
                    <li key={w.cui}>
                      <div className="min-w-0">
                        <p className="nm">{w.name || `CUI ${w.cui}`}</p>
                        <p className="meta">
                          CUI {w.cui}
                          {w.lastCheckedAt ? ` · verificat ${formatDate(w.lastCheckedAt)}` : ' · prima verificare la sweep-ul lunar'}
                        </p>
                      </div>
                      <button type="button" onClick={() => removeWatch(w.cui)}
                        aria-label={`Oprește monitorizarea pentru CUI ${w.cui}`}
                        className="ct-icon">
                        <Trash2 size={16} />
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </section>

            <AssistantAccess />

            <AccountDeletion email={user.email} isPro={isPro} onDeleted={accountDeleted} />

            <button type="button" onClick={signOut} className="ct-icon ct-signout">
              <LogOut size={16} />
              Deconectează-te
            </button>
          </>
        )}
      </div>
    </SitePage>
  )
}
