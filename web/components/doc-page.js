import '@/components/doc-page.css'

// Title block for the pages inside <SitePage>: the landing's kicker, a large
// heading and an optional lead paragraph.
export function PageHead({ kicker, title, children, meta, aside }) {
  return (
    <div className="flex flex-col gap-5 sm:flex-row sm:items-end sm:justify-between">
      <div className="doc-head">
        {kicker && <div className="lp-kicker">{kicker}</div>}
        <h1 className="doc-title">{title}</h1>
        {meta && <div className="doc-meta">{meta}</div>}
        {children && <p className="doc-lead">{children}</p>}
      </div>
      {aside}
    </div>
  )
}

export function DocFooter({ links }) {
  return (
    <footer className="doc-foot">
      <span>© 2026 paianjenul.ro</span>
      <nav aria-label="Linkuri">
        {links.map(l => <a key={l.href} href={l.href} className="lp-link-dim">{l.label}</a>)}
      </nav>
    </footer>
  )
}
