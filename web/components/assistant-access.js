'use client'

// /cont section for assistant access (task 730): today's lookups, the
// assistants connected through OAuth, and the API keys the CLI uses.
// Styled by app/cont/cont.css (ct-*), the only page that renders it.
import { useCallback, useEffect, useState } from 'react'
import { Bot, KeyRound, Loader2, Trash2, Copy, Check } from 'lucide-react'

function when(value) {
  if (!value) return 'niciodată'
  try {
    return new Date(value).toLocaleDateString('ro-RO', { day: 'numeric', month: 'short', year: 'numeric' })
  } catch {
    return '?'
  }
}

export default function AssistantAccess() {
  const [usage, setUsage] = useState(null)
  const [grants, setGrants] = useState([])
  const [keys, setKeys] = useState([])
  const [newKey, setNewKey] = useState(null)
  const [copied, setCopied] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)

  const load = useCallback(async () => {
    const [u, g, k] = await Promise.all([
      fetch('/api/v1/usage').then(r => r.json()).catch(() => null),
      fetch('/api/oauth/grants').then(r => r.json()).catch(() => null),
      fetch('/api/v1/keys').then(r => r.json()).catch(() => null),
    ])
    setUsage(u?.data || null)
    setGrants(g?.grants || [])
    setKeys(k?.keys || [])
  }, [])

  useEffect(() => { load() }, [load])

  const revoke = async (id) => {
    await fetch(`/api/oauth/grants/${encodeURIComponent(id)}`, { method: 'DELETE' })
    load()
  }

  const removeKey = async (id) => {
    await fetch(`/api/v1/keys/${encodeURIComponent(id)}`, { method: 'DELETE' })
    if (newKey) setNewKey(null)
    load()
  }

  const createKey = async () => {
    setBusy(true); setError(null)
    const res = await fetch('/api/v1/keys', { method: 'POST' })
    const json = await res.json().catch(() => ({}))
    setBusy(false)
    if (!res.ok) { setError(json.error || 'Nu am putut crea cheia.'); return }
    setNewKey(json.key)
    setCopied(false)
    load()
  }

  const copy = async () => {
    try { await navigator.clipboard.writeText(newKey); setCopied(true) } catch {}
  }

  return (
    <section className="lp-glass inv-card ct-card">
      <div className="ct-title">
        <Bot size={18} />
        <h2>Asistenți AI și API</h2>
      </div>
      <p className="ct-text">
        Folosește Paianjenul din Claude (claude.ai, Claude Desktop, Claude Code) adăugând conectorul
        <code className="ct-code mx-1">https://www.paianjenul.ro/mcp</code>
        sau din terminal cu <code className="ct-code mx-1">npx paianjenul</code>
        și prin API, cu o cheie de mai jos. Detalii pe <a href="/pro">pagina planurilor</a>.
      </p>
      {usage && (
        <p className="ct-text">
          Azi: <strong>{usage.used} din {usage.limit}</strong> firme verificate
          {usage.plan === 'free' ? ' (planul gratuit, se resetează la miezul nopții)' : ' (Pro)'}.
        </p>
      )}

      <h3>Aplicații conectate</h3>
      {grants.length ? (
        <ul className="ct-list">
          {grants.map(g => (
            <li key={g.id}>
              <div className="min-w-0">
                <p className="nm">{g.name}</p>
                <p className="meta">conectată {when(g.createdAt)} · folosită {when(g.lastUsedAt)}</p>
              </div>
              <button type="button" onClick={() => revoke(g.id)} className="ct-icon">
                Revocă
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="ct-small">Nicio aplicație conectată.</p>
      )}

      <h3>Chei API</h3>
      {newKey && (
        <div className="ct-note accent flex-col">
          <p className="ct-small">Copiaz-o acum: nu o mai afișăm a doua oară.</p>
          <div className="ct-key w-full">
            <code className="ct-code">{newKey}</code>
            <button type="button" onClick={copy} aria-label="Copiază cheia" className="ct-icon accent">
              {copied ? <Check size={16} /> : <Copy size={16} />}
            </button>
          </div>
          <p className="ct-small">În terminal: <code className="ct-code">npx paianjenul login</code>, apoi lipește cheia. Prin API: trimite-o în antetul <code className="ct-code">Authorization: Bearer</code>.</p>
        </div>
      )}
      {keys.length > 0 && (
        <ul className="ct-list">
          {keys.map(k => (
            <li key={k.id}>
              <div className="min-w-0">
                <p className="nm mono">{k.prefix}…</p>
                <p className="meta">creată {when(k.createdAt)} · folosită {when(k.lastUsedAt)}</p>
              </div>
              <button type="button" onClick={() => removeKey(k.id)} aria-label={`Șterge cheia ${k.prefix}`}
                className="ct-icon">
                <Trash2 size={16} />
              </button>
            </li>
          ))}
        </ul>
      )}
      <button type="button" onClick={createKey} disabled={busy} className="lp-btn-outline inv-btn self-start">
        {busy ? <Loader2 size={16} className="animate-spin" /> : <KeyRound size={16} />}
        Creează o cheie API
      </button>
      {error && <p className="ct-small" style={{ color: 'var(--lp-bad)' }}>{error}</p>}
    </section>
  )
}
