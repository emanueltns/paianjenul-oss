// Shared brand mark; the landing and /explore render the same web.
export default function SpiderWebIcon({ size = 24, className = '' }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={className} aria-hidden="true">
      <circle cx="12" cy="12" r="1.6" fill="currentColor" />
      <path d="M12 2v8m0 4v8M2 12h8m4 0h8M5 5l4.6 4.6M14.4 14.4L19 19M5 19l4.6-4.6M14.4 9.6L19 5" stroke="currentColor" strokeWidth="1.1" />
      <circle cx="12" cy="12" r="6" stroke="currentColor" strokeWidth="1" opacity="0.35" />
      <circle cx="12" cy="12" r="9.4" stroke="currentColor" strokeWidth="1" opacity="0.18" />
    </svg>
  )
}
