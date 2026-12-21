// The site mark (app/icon.svg) drawn in currentColor, so it reads on both
// themes. Every page header uses this one component: a page that draws its
// own mark drifts from the landing (2026-10-08).
export default function LogoMark({ size = 28, color = 'var(--lp-logo)' }) {
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" aria-hidden="true" style={{ color }} className="shrink-0">
      <g stroke="currentColor" strokeWidth="2.5" fill="none">
        <circle cx="32" cy="32" r="7" />
        <path d="M32 25V8M32 39v17M25 32H8M39 32h17M27 27L15 15M37 27l12-12M27 37L15 49M37 37l12 12" />
        <path d="M32 13a19 19 0 0 1 19 19M32 51a19 19 0 0 1-19-19" opacity="0.5" />
      </g>
      <circle cx="32" cy="32" r="3.5" fill="currentColor" />
    </svg>
  )
}
