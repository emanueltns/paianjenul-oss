'use client'

import { Suspense, useCallback, useEffect, useState } from 'react'
import { useSearchParams } from 'next/navigation'
import { CheckCircle2, Clock, Heart, Loader2, Plus, X } from 'lucide-react'
import SitePage from '@/components/site/site-page'
import { AccountDialog } from '@/components/account'
import { PageHead } from '@/components/doc-page'
import {
  REQUEST_TYPES, RequestForm, forgetPendingRequests, readPendingRequests,
} from '@/components/request-form'

const POLL_MS = 30_000
const PENDING_MAX_AGE_MS = 7 * 24 * 3600_000

const COLUMNS = [
  { status: 'open', label: 'Deschis', hint: 'Așteaptă rândul. Cele cu mai multe voturi intră primele.' },
  { status: 'in_progress', label: 'În lucru', hint: 'Lucrăm la ele acum.' },
  { status: 'done', label: 'Gata', hint: 'Live pe paianjenul.ro.' },
]

const TYPE_LABEL = Object.fromEntries(REQUEST_TYPES.map(t => [t.value, t.label]))

// Remembers this browser's votes. Created on the first vote, which the
// visitor asked for, so it needs no cookie consent and is kept apart from the
// analytics id. An analytics id from before the split is taken over, so the
// votes it cast still show as this browser's.
const LIKE_KEY = 'paianjen-like-id'

function readLikeId() {
  try {
    return localStorage.getItem(LIKE_KEY) || localStorage.getItem('paianjen-vid')
  } catch {
    return null
  }
}

function ensureLikeId() {
  try {
    const id = readLikeId() || crypto.randomUUID()
    localStorage.setItem(LIKE_KEY, id)
    return id
  } catch {
    return null
  }
}

function formatDate(value) {
  if (!value) return null
  try {
    return new Date(value).toLocaleDateString('ro-RO', { day: 'numeric', month: 'long' })
  } catch {
    return null
  }
}

function TypeBadge({ type }) {
  return (
    <span className="cr-badge">
      {TYPE_LABEL[type] || type}
    </span>
  )
}

function RequestCard({ item, onLike, busy }) {
  const when = item.status === 'done'
    ? item.doneAt && `Gata pe ${formatDate(item.doneAt)}`
    : item.status === 'in_progress'
      ? item.startedAt && `În lucru din ${formatDate(item.startedAt)}`
      : item.publishedAt && `Adăugată pe ${formatDate(item.publishedAt)}`
  return (
    <li className="lp-glass cr-card">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <TypeBadge type={item.type} />
          <h3 className="mt-2 text-[14.5px] font-semibold leading-snug" style={{ color: 'var(--lp-heading)' }}>{item.title}</h3>
          {item.summary && <p className="mt-1 text-[13px] leading-relaxed" style={{ color: 'var(--lp-muted)' }}>{item.summary}</p>}
          {when && <p className="lp-mono mt-2 text-[11px]" style={{ color: 'var(--lp-faint)' }}>{when}</p>}
        </div>
        <button
          onClick={() => onLike(item)}
          disabled={busy}
          aria-pressed={item.liked}
          aria-label={item.liked ? 'Retrage votul' : 'Votează cererea'}
          className="cr-like"
        >
          <Heart size={14} className={item.liked ? 'fill-current' : ''} />
          <span className="mt-0.5 font-semibold tabular-nums">{item.likes}</span>
        </button>
      </div>
    </li>
  )
}

function PendingCard({ item }) {
  return (
    <li className="cr-pending">
      <div className="flex items-center gap-2">
        <TypeBadge type={item.type} />
        <span className="cr-warn flex items-center gap-1 text-[11.5px] font-medium"><Clock size={12} /> În verificare</span>
      </div>
      <h3 className="mt-2 text-[14.5px] font-semibold leading-snug" style={{ color: 'var(--lp-heading)' }}>{item.title}</h3>
      <p className="mt-1 text-[12.5px]" style={{ color: 'var(--lp-dim)' }}>
        Doar tu o vezi acum. O publicăm după ce o citim, de obicei în câteva ore.
      </p>
    </li>
  )
}

function Board() {
  const params = useSearchParams()
  const justSent = params.get('trimis') === '1'
  const [items, setItems] = useState(null)
  const [error, setError] = useState(false)
  const [pending, setPending] = useState([])
  const [busyId, setBusyId] = useState(null)
  const [formOpen, setFormOpen] = useState(false)
  const [sentNotice, setSentNotice] = useState(justSent)
  const [tab, setTab] = useState('open')

  const load = useCallback(async () => {
    try {
      const vid = readLikeId()
      const res = await fetch(`/api/requests${vid ? `?vid=${encodeURIComponent(vid)}` : ''}`, { cache: 'no-store' })
      if (!res.ok) throw new Error(String(res.status))
      const data = await res.json()
      const list = data.items || []
      setItems(list)
      setError(false)
      // A local card goes once the board shows the same id. A request triage
      // rejected or merged into another never appears, so it ages out instead.
      const published = new Set(list.map(i => i.id))
      const mine = readPendingRequests()
      const stale = mine
        .filter(r => published.has(r.id) || Date.now() - Date.parse(r.createdAt) > PENDING_MAX_AGE_MS)
        .map(r => r.id)
      if (stale.length) forgetPendingRequests(stale)
      setPending(mine.filter(r => !stale.includes(r.id)))
    } catch {
      setError(true)
    }
  }, [])

  useEffect(() => {
    load()
    const timer = setInterval(() => { if (!document.hidden) load() }, POLL_MS)
    return () => clearInterval(timer)
  }, [load])

  const like = async item => {
    const vid = ensureLikeId()
    if (!vid) return
    setBusyId(item.id)
    setItems(list => list.map(i => i.id === item.id
      ? { ...i, liked: !i.liked, likes: Math.max(0, i.likes + (i.liked ? -1 : 1)) }
      : i))
    try {
      const res = await fetch(`/api/requests/${item.id}/like`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ vid }),
      })
      const data = await res.json().catch(() => ({}))
      if (res.ok) {
        setItems(list => list.map(i => i.id === item.id ? { ...i, liked: data.liked, likes: data.likes } : i))
      } else {
        await load()
      }
    } finally {
      setBusyId(null)
    }
  }

  const byStatus = status => (items || []).filter(i => i.status === status)

  return (
    <>
      <PageHead
        kicker="Cereri și idei"
        title="Ce construim pentru voi"
        aside={(
          <button
            onClick={() => { setFormOpen(o => !o); setSentNotice(false) }}
            className="lp-btn doc-btn shrink-0 self-start sm:self-auto"
          >
            {formOpen ? <X size={16} /> : <Plus size={16} />}
            {formOpen ? 'Închide' : 'Trimite o cerere'}
          </button>
        )}
      >
        Fiecare cerere trimisă din platformă ajunge aici după ce o citim. Votează ce te
        interesează: cele cu cele mai multe voturi intră primele în lucru.
      </PageHead>

      {sentNotice && (
        <div className="lp-glass cr-sent mt-6" role="status">
          <CheckCircle2 size={18} className="doc-ok mt-0.5 shrink-0" />
          <p>
            Am primit cererea ta. O citim și o publicăm aici, apoi vezi pe pagina asta când intră
            în lucru și când e gata. Dacă ne-ai lăsat emailul, ți-am trimis o confirmare și îți
            scriem din nou când e gata.
          </p>
        </div>
      )}

      {formOpen && (
        <div className="lp-glass doc-card mt-6 max-w-xl">
          <RequestForm onSent={() => { setFormOpen(false); setSentNotice(true); load() }} />
        </div>
      )}

      {pending.length > 0 && (
        <section className="mt-8">
          <h2 className="lp-mono cr-warn m-0 text-[12px] font-semibold uppercase tracking-[0.08em]">Trimise de tine</h2>
          <ul className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {pending.map(p => <PendingCard key={p.id} item={p} />)}
          </ul>
        </section>
      )}

      {/* Phones get tabs; three side-by-side columns do not fit. */}
      <div className="cr-tabs mt-8" role="tablist">
        {COLUMNS.map(c => (
          <button
            key={c.status}
            role="tab"
            aria-selected={tab === c.status}
            onClick={() => setTab(c.status)}
          >
            {c.label} {items && <span className="c">({byStatus(c.status).length})</span>}
          </button>
        ))}
      </div>

      {items === null && !error && (
        <div className="mt-16 flex justify-center" style={{ color: 'var(--lp-dim)' }}><Loader2 className="animate-spin" /></div>
      )}
      {error && items === null && (
        <p className="mt-10 text-center text-[14px]" style={{ color: 'var(--lp-muted)' }}>Nu am putut încărca cererile. Încearcă din nou peste câteva secunde.</p>
      )}

      {items && (
        <div className="mt-4 grid gap-6 md:mt-8 md:grid-cols-3">
          {COLUMNS.map(c => {
            const list = byStatus(c.status)
            return (
              <section key={c.status} className={tab === c.status ? '' : 'hidden md:block'}>
                <div className="cr-col-h">
                  <h2 className="m-0 text-[16px] font-semibold" style={{ color: 'var(--lp-heading)' }}>{c.label}</h2>
                  <span className="lp-mono text-[12px] tabular-nums" style={{ color: 'var(--lp-dim)' }}>{list.length}</span>
                </div>
                <p className="mt-1 text-[12.5px]" style={{ color: 'var(--lp-dim)' }}>{c.hint}</p>
                <ul className="mt-3 space-y-3">
                  {list.map(item => (
                    <RequestCard key={item.id} item={item} onLike={like} busy={busyId === item.id} />
                  ))}
                  {list.length === 0 && (
                    <li className="cr-empty">
                      Nimic aici deocamdată.
                    </li>
                  )}
                </ul>
              </section>
            )
          })}
        </div>
      )}

    <AccountDialog />
    </>
  )
}

export default function CereriPage() {
  return (
    <SitePage tag="CERERI ȘI IDEI">
      <Suspense fallback={null}>
        <Board />
      </Suspense>
    </SitePage>
  )
}
