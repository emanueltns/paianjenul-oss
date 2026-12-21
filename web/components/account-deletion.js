'use client'

import { useState } from 'react'
import { Loader2, Trash2 } from 'lucide-react'

// Browser keys that hold this person's own data. The rest (theme, language,
// consent) are preferences, not personal data.
const PERSONAL_KEYS = ['paianjen-gate-email', 'paianjen-autosave', 'paianjen-my-requests']

// The /cont card behind POST /api/account/delete. Two steps: the button opens
// the confirmation, and only the account's own address typed back enables
// the final delete.
export default function AccountDeletion({ email, isPro, onDeleted }) {
  const [open, setOpen] = useState(false)
  const [typed, setTyped] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const matches = typed.trim().toLowerCase() === String(email || '').toLowerCase()

  const erase = async (e) => {
    e.preventDefault()
    if (!matches) return
    setBusy(true)
    setError('')
    try {
      const res = await fetch('/api/account/delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirm: typed.trim() }),
      })
      const json = await res.json().catch(() => ({}))
      if (!res.ok) {
        setError(json.error || 'Nu am putut șterge contul. Încearcă din nou.')
        return
      }
      try { PERSONAL_KEYS.forEach(k => localStorage.removeItem(k)) } catch {}
      onDeleted(json.data || {})
    } catch {
      setError('Eroare de rețea. Încearcă din nou.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="lp-glass inv-card ct-card">
      <div className="ct-title ct-danger-title">
        <Trash2 size={18} />
        <h2>Șterge contul</h2>
      </div>
      <p className="ct-text">
        Ștergem contul și tot ce e legat de el: firmele monitorizate, investigațiile salvate, cheile API,
        asistenții conectați, cererile și ideile trimise și abonarea la newsletter.
        {isPro && ' Abonamentul Pro se anulează imediat, iar perioada rămasă nu se rambursează.'}
      </p>

      {!open ? (
        <button type="button" onClick={() => setOpen(true)} className="lp-btn-outline inv-btn ct-danger self-start">
          <Trash2 size={16} />
          Șterge contul
        </button>
      ) : (
        <form onSubmit={erase} className="flex flex-col gap-3">
          <p className="ct-small">
            Rămâne doar ce cere legea: plățile și facturile, în Stripe, pentru legea fiscală. Ștergerea nu se
            poate anula.
          </p>
          <label className="ct-small" htmlFor="ct-delete-confirm">
            Scrie adresa contului, <strong>{email}</strong>, ca să confirmi.
          </label>
          <div className="ct-form">
            <input
              id="ct-delete-confirm"
              type="email"
              autoComplete="off"
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
              placeholder={email}
              className="ct-input"
            />
            <button type="submit" disabled={!matches || busy} className="lp-btn-outline inv-btn ct-danger">
              {busy && <Loader2 size={16} className="animate-spin" />}
              Șterge definitiv
            </button>
          </div>
          <button type="button" onClick={() => { setOpen(false); setTyped(''); setError('') }}
            className="ct-icon ct-signout">
            Renunță
          </button>
          {error && <p className="ct-note bad" role="alert">{error}</p>}
        </form>
      )}
    </section>
  )
}
