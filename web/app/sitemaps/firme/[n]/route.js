import { SITE, firmPath, indexingEnabled, getPublicCuis, isSoleTrader } from '@/lib/server/publicCompany'

// One sitemap of up to 50 000 indexable firms, in CUI order (task 742).
// Sole traders (PFA, II, IF, PF, AF) are excluded so personal names stay out
// of Google search results (owner, 2026-12-16).
export const revalidate = 86400

export async function GET(_req, { params }) {
  const n = Number(params.n)
  if (!Number.isInteger(n) || n < 0) return new Response('not found', { status: 404 })
  const rawRows = indexingEnabled() ? (await getPublicCuis(n)).rows : []
  if (indexingEnabled() && rawRows.length === 0) return new Response('not found', { status: 404 })
  const rows = rawRows.filter(r => !isSoleTrader({ name: r.name }))
  const urls = rows.map(r => `<url><loc>${SITE}${encodeURI(firmPath(r.cui, r.name))}</loc></url>`).join('')
  return new Response(
    `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls}</urlset>`,
    { headers: { 'Content-Type': 'application/xml; charset=utf-8' } })
}
