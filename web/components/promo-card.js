// Reusable promo card (featured layout) shown in the investigate sidebar's
// empty search state. Mirrors the existing dark-slate shell classes so it
// inherits the [data-theme="light"] overrides in app/globals.css for free.
// Accent color is applied inline from each ad's brand hex (see lib/ads.js).
// The CTA uses an inline white color rather than the `text-white` class on
// purpose: in light mode globals.css darkens `.text-white` unless it sits in a
// real <button>, which would kill the contrast on the colored CTA.
export default function PromoCard({ badge, title, body, cta, url, accent = '#ef4444', utm = '' }) {
  return (
    <a
      href={`${url}${utm}`}
      target="_blank"
      rel="noopener noreferrer sponsored"
      className="block p-4 rounded-xl bg-gradient-to-br from-slate-900/60 to-slate-800/30 border border-slate-700/30 text-center transition-colors group"
      onMouseEnter={(e) => { e.currentTarget.style.borderColor = `${accent}66` }}
      onMouseLeave={(e) => { e.currentTarget.style.borderColor = '' }}
    >
      <div className="mx-auto w-9 h-9 rounded-full flex items-center justify-center mb-2" style={{ backgroundColor: `${accent}1f` }}>
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="w-4 h-4" style={{ color: accent }} aria-hidden="true">
          <path d="m16 16 3-8 3 8c-.87.65-1.92 1-3 1s-2.13-.35-3-1Z" />
          <path d="m2 16 3-8 3 8c-.87.65-1.92 1-3 1s-2.13-.35-3-1Z" />
          <path d="M7 21h10" />
          <path d="M12 3v18" />
          <path d="M3 7h2c2 0 5-1 7-2 2 1 5 2 7 2h2" />
        </svg>
      </div>
      {badge && (
        <div className="text-[9px] font-semibold uppercase tracking-wide" style={{ color: accent }}>{badge}</div>
      )}
      <div className="text-sm font-semibold text-slate-200 leading-snug mt-1 break-words">{title}</div>
      <div className="text-[11px] text-slate-500 mt-1.5 leading-relaxed break-words">{body}</div>
      <span
        className="mt-3 inline-flex items-center justify-center gap-1 w-full px-3 py-2 rounded-lg text-[11px] font-semibold transition-opacity group-hover:opacity-90"
        style={{ backgroundColor: accent, color: '#ffffff' }}
      >
        {cta}
        <span aria-hidden="true">→</span>
      </span>
    </a>
  )
}
