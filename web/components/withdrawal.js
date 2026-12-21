'use client'

import { useEffect, useState } from 'react'
import { Loader2, Undo2 } from 'lucide-react'

const dateTime = value => new Date(value).toLocaleString('ro-RO', {
  timeZone: 'Europe/Bucharest', day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit',
})
const dateOnly = value => new Date(value).toLocaleDateString('ro-RO', {
  timeZone: 'Europe/Bucharest', day: 'numeric', month: 'long', year: 'numeric',
})
const money = (amount, currency) => new Intl.NumberFormat('ro-RO', {
  style: 'currency', currency: String(currency || 'eur').toUpperCase(),
}).format((amount || 0) / 100)

// The withdrawal function on /cont (OUG 18/2026): shown only while the
// server says the 14 days from the first payment are still running. Two
// steps, labelled as the law asks: "Retrage-te din contract" opens the
// statement, "Confirmă retragerea" sends it.
export default function Withdrawal({ email, onWithdrawn }) {
  const [state, setState] = useState(null)
  const [open, setOpen] = useState(false)
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    let live = true
    fetch('/api/billing/withdrawal', { cache: 'no-store' })
      .then(r => (r.ok ? r.json() : null))
      .then(json => { if (live) setState(json?.data || null) })
      .catch(() => {})
    return () => { live = false }
  }, [])

  if (!state?.eligible) return null

  const confirm = async (e) => {
    e.preventDefault()
    if (!name.trim()) return
    setBusy(true)
    setError('')
    try {
      const res = await fetch('/api/billing/withdraw', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: name.trim() }),
      })
      const json = await res.json().catch(() => ({}))
      if (!res.ok) {
        setError(json.error || 'Retragerea nu a mers. Încearcă din nou.')
        return
      }
      setState(null)
      onWithdrawn(json)
    } catch {
      setError('Eroare de rețea. Încearcă din nou.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="lp-glass inv-card ct-card">
      <div className="ct-title">
        <Undo2 size={18} />
        <h2>Retragere din contract</h2>
      </div>
      <p className="ct-text">
        Ai plătit prima dată pe {dateOnly(state.paidAt)}. Ca consumator, te poți retrage din contract până
        pe <strong>{dateTime(new Date(new Date(state.deadline).getTime() - 60000))}</strong>, fără să spui de ce:
        abonamentul se anulează imediat și primești înapoi integral prima plată
        {state.amount ? <>, <strong>{money(state.amount, state.currency)}</strong>, pe același card</> : null}.
      </p>

      {!open ? (
        <button type="button" onClick={() => setOpen(true)} className="lp-btn-outline inv-btn self-start">
          <Undo2 size={16} />
          Retrage-te din contract
        </button>
      ) : (
        <form onSubmit={confirm} className="flex flex-col gap-3">
          <p className="ct-small">
            Declarație: <strong>Mă retrag din contractul de abonament Paianjenul Pro.</strong> Confirmarea, cu data și
            ora la care am primit-o, vine pe <strong>{email}</strong>.
          </p>
          <label className="ct-small" htmlFor="ct-withdraw-name">Numele tău</label>
          <div className="ct-form">
            <input
              id="ct-withdraw-name"
              type="text"
              autoComplete="name"
              required
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Prenume și nume"
              className="ct-input"
            />
            <button type="submit" disabled={!name.trim() || busy} className="lp-btn-outline inv-btn">
              {busy && <Loader2 size={16} className="animate-spin" />}
              Confirmă retragerea
            </button>
          </div>
          <button type="button" onClick={() => { setOpen(false); setError('') }} className="ct-icon ct-signout">
            Renunță
          </button>
          {error && <p className="ct-note bad" role="alert">{error}</p>}
        </form>
      )}
    </section>
  )
}
