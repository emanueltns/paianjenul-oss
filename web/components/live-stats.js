'use client'

import { useState, useEffect } from 'react'
import { SID_KEY, analyticsAllowed, getVid, onConsentChange } from '@/lib/consent'

// Shared "N live / M vizite" pill. Owns its own heartbeat, so every page
// that mounts it both counts toward the numbers and displays them. The
// heartbeat needs the per-tab and the persistent ids, so a visitor counts
// only after "Accept toate"; without it the pill only reads the numbers.
export default function LiveStats({ className = '' }) {
  const [live, setLive] = useState(0)
  const [total, setTotal] = useState(0)

  useEffect(() => {
    let on = true
    const show = d => { if (on && d.liveCount != null) setLive(d.liveCount) }

    const beat = () => {
      if (!analyticsAllowed()) {
        fetch('/api/live/count').then(r => r.json()).then(show).catch(() => {})
        return
      }
      let sid = null
      try {
        sid = sessionStorage.getItem(SID_KEY)
        if (!sid) { sid = crypto.randomUUID(); sessionStorage.setItem(SID_KEY, sid) }
      } catch {}
      fetch('/api/live/heartbeat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: sid, vid: getVid() }),
      }).then(r => r.json()).then(show).catch(() => {})
    }
    beat()
    const off = onConsentChange(beat)
    fetch('/api/live/stats')
      .then(r => r.json())
      .then(d => { if (on && d.totalVisits) setTotal(d.totalVisits) })
      .catch(() => {})
    const interval = setInterval(beat, 30000)
    return () => { on = false; clearInterval(interval); off() }
  }, [])

  if (!live && !total) return null
  const nf = new Intl.NumberFormat('ro-RO')

  return (
    <span className={`inline-flex items-center gap-1.5 rounded-full border border-emerald-500/20 bg-emerald-500/10 px-2.5 py-0.5 ${className}`}>
      <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-400" />
      <span className="text-[10px] font-medium text-white">{live}</span>
      <span className="text-[10px] text-emerald-400/70">live</span>
      <span className="text-[10px] text-[#5C6478]">/</span>
      <span className="font-data text-[10px] text-[#EAE5D8]">{nf.format(total)}</span>
      <span className="text-[10px] text-[#8C94A6]">vizite</span>
    </span>
  )
}
