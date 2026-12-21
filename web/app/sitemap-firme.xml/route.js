import { SITE, indexingEnabled, getPublicCuis } from '@/lib/server/publicCompany'

// Sitemap index for the public company pages (task 742), listed in
// robots.txt next to /sitemap.xml. Empty while indexing is switched off.
// Built per request: a build-time render would freeze whatever the
// indexing switch was during the build. The CDN caches it for a day.
export const dynamic = 'force-dynamic'

export async function GET() {
  let pages = 0
  if (indexingEnabled()) pages = (await getPublicCuis(0)).pages
  const entries = Array.from({ length: pages }, (_, n) =>
    `<sitemap><loc>${SITE}/sitemaps/firme/${n}</loc></sitemap>`).join('')
  return new Response(
    `<?xml version="1.0" encoding="UTF-8"?><sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${entries}</sitemapindex>`,
    { headers: { 'Content-Type': 'application/xml; charset=utf-8', 'Cache-Control': 'public, s-maxage=86400' } })
}
