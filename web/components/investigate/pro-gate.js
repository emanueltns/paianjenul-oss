'use client'

import { Sparkles } from 'lucide-react'
import { openAccountDialog } from '@/components/account'

// Owner, 2026-10-08: a non-Pro visitor sees every Pro block in place, under a
// semi-blurred layer with one Pro button in the middle. The layer shows
// `preview`, never `children`: the real block may make metered requests (the
// satellite tile) or carry paid data that devtools could un-blur.
export default function ProGate({ isPro, title, text, preview, children, className = '' }) {
  if (isPro) return children
  return (
    <div className={`inv-progate ${className}`} data-progate="locked">
      <div className="inv-progate-under" aria-hidden="true" {...{ inert: '' }}>{preview}</div>
      <div className="inv-progate-ov">
        {title && <b>{title}</b>}
        {text && <span>{text}</span>}
        <button type="button" className="inv-progate-btn" onClick={() => openAccountDialog('upgrade')}
          aria-label={title ? `Deblochează ${title} cu Pro` : 'Deblochează cu Pro'}>
          <Sparkles size={14} aria-hidden="true" /> Pro
        </button>
      </div>
    </div>
  )
}
