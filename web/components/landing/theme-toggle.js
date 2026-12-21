'use client'

import { Sun, Moon, SunMoon } from 'lucide-react'

const NEXT = { auto: 'light', light: 'dark', dark: 'auto' }
const ICON = { auto: SunMoon, light: Sun, dark: Moon }

// One button cycling auto, light, dark: it fits the 390px nav where a
// three-way segmented control does not.
export default function ThemeToggle({ mode, labels, onChange }) {
  const Icon = ICON[mode] || SunMoon
  return (
    <button type="button" className="lp-icon-btn shrink-0" onClick={() => onChange(NEXT[mode] || 'light')}
      aria-label={labels[mode]} title={labels[mode]} data-theme-mode={mode}>
      <Icon size={16} aria-hidden="true" />
    </button>
  )
}
