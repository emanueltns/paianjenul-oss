const SITE = 'https://www.paianjenul.ro'

/** Public pages only. /investigate is noindex + robots-disallowed on purpose
 * (the live tool, not a document). /admin is operator-only. /explore is an
 * old address that next.config.js redirects into /investigate. */
export default function sitemap() {
  const now = new Date()
  return [
    { url: `${SITE}/`, lastModified: now, changeFrequency: 'weekly', priority: 1 },
    { url: `${SITE}/pro`, lastModified: now, changeFrequency: 'monthly', priority: 0.6 },
    { url: `${SITE}/sanctiuni`, lastModified: now, changeFrequency: 'monthly', priority: 0.5 },
    { url: `${SITE}/cereri`, lastModified: now, changeFrequency: 'daily', priority: 0.5 },
  ]
}
