'use client'

import { statusKind, statusShort } from '@/lib/investigate-client'

export function StatusPill({ label }) {
  return (
    <span className={`inv-pill ${statusKind(label)}`} title={label || ''}>
      <i aria-hidden="true" />{statusShort(label)}
    </span>
  )
}

export function ActiveSwitch({ on, onChange, label = 'Doar firme active' }) {
  return (
    <button type="button" role="switch" aria-checked={on} className="inv-switch" onClick={() => onChange(!on)}>
      <span className="tr" aria-hidden="true" />{label}
    </button>
  )
}
