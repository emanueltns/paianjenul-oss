// The "Made with freeapp.ai" credit, the same line on every page that has a
// footer: the landing, the /investigate search home and every SitePage.
export default function MadeWith({ className = '' }) {
  return (
    <a href="https://freeapp.ai" target="_blank" rel="noopener" className={`made-with lp-link-dim ${className}`}>
      Made with <b>freeapp.ai</b>
    </a>
  )
}
