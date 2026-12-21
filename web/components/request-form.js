'use client'

import { useEffect, useState } from 'react'
import { Bug, Sparkles, Lightbulb, Loader2 } from 'lucide-react'
import { useAccount } from '@/components/account'

// Requests the visitor sent from this browser that the triage pass has not
// published yet. /cereri shows them as "În verificare" so a fresh submission
// never looks lost. Raw text stays on this device; the public API never
// returns unapproved items.
const PENDING_KEY = 'paianjen-my-requests'

export const REQUEST_TYPES = [
  { value: 'bug', icon: Bug, label: 'Problemă' },
  { value: 'feature', icon: Sparkles, label: 'Funcționalitate' },
  { value: 'idee', icon: Lightbulb, label: 'Idee' },
]

export function readPendingRequests() {
  try {
    const list = JSON.parse(localStorage.getItem(PENDING_KEY) || '[]')
    return Array.isArray(list) ? list : []
  } catch {
    return []
  }
}

export function forgetPendingRequests(ids) {
  try {
    const keep = readPendingRequests().filter(r => !ids.includes(r.id))
    localStorage.setItem(PENDING_KEY, JSON.stringify(keep))
  } catch {}
}

// Throws with the server's message on a refusal, so each form shows it inline.
export async function submitRequest({ type, title, description, email }) {
  const res = await fetch('/api/feedback', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ type, title, description, email }),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error || 'Nu am putut trimite cererea.')
  try {
    const entry = { id: data.id, type, title: title.trim().slice(0, 200), createdAt: new Date().toISOString() }
    localStorage.setItem(PENDING_KEY, JSON.stringify([entry, ...readPendingRequests()].slice(0, 20)))
  } catch {}
  return data
}

export function RequestForm({ onSent }) {
  const { user } = useAccount()
  const signedInEmail = user?.email || ''
  const [type, setType] = useState('feature')
  const [title, setTitle] = useState('')
  const [description, setDescription] = useState('')
  const [email, setEmail] = useState('')
  const [state, setState] = useState(null) // 'loading' | { error }

  useEffect(() => { if (signedInEmail) setEmail(signedInEmail) }, [signedInEmail])

  const send = async e => {
    e.preventDefault()
    if (!title.trim()) return
    setState('loading')
    try {
      const data = await submitRequest({ type, title, description, email })
      setTitle('')
      setDescription('')
      setState(null)
      onSent?.(data)
    } catch (err) {
      setState({ error: err.message })
    }
  }

  // Styled by components/doc-page.css (.lp tokens); /cereri is the only renderer.
  const input = 'doc-input'

  return (
    <form onSubmit={send} className="flex flex-col gap-3">
      <div className="flex flex-wrap gap-1.5">
        {REQUEST_TYPES.map(t => (
          <button
            key={t.value}
            type="button"
            onClick={() => setType(t.value)}
            aria-pressed={type === t.value}
            className="doc-pill"
          >
            <t.icon size={13} />
            {t.label}
          </button>
        ))}
      </div>
      <input
        type="text"
        required
        maxLength={200}
        value={title}
        onChange={e => setTitle(e.target.value)}
        placeholder="Ce ai vrea să schimbăm? (pe scurt)"
        aria-label="Titlul cererii"
        className={input}
      />
      <textarea
        rows={3}
        maxLength={4000}
        value={description}
        onChange={e => setDescription(e.target.value)}
        placeholder="Detalii (opțional)"
        aria-label="Detalii"
        className={`${input} resize-none`}
      />
      <input
        type="email"
        value={email}
        onChange={e => setEmail(e.target.value)}
        readOnly={!!signedInEmail}
        placeholder="Email, ca să te anunțăm când e gata (opțional)"
        aria-label="Adresa ta de email"
        className={input}
      />
      <p className="m-0 text-[12.5px] leading-relaxed" style={{ color: 'var(--lp-dim)' }}>
        Citim fiecare cerere și o publicăm aici, fără numele sau emailul tău.
      </p>
      <div className="flex items-center justify-between gap-3">
        {state?.error ? <p className="doc-bad m-0 text-[13px]" role="alert">{state.error}</p> : <span />}
        <button
          type="submit"
          disabled={state === 'loading'}
          className="lp-btn doc-btn shrink-0"
        >
          {state === 'loading' ? <Loader2 size={15} className="animate-spin" /> : 'Trimite'}
        </button>
      </div>
    </form>
  )
}
