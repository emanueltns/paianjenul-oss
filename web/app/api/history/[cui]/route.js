import { NextResponse } from 'next/server'
import proGate from '@/lib/server/pro-gate'
import { companyApi, UpstreamError } from '@/lib/server/upstream'

// A route that exports only GET keeps every fetch in the Next data cache,
// the gate's read of the feature switches included, so switching the feature
// off would change nothing until the next deploy.
export const fetchCache = 'force-no-store'

const noStore = { 'Cache-Control': 'no-store' }

// GET /api/history/{cui}: what changed in a firm month by month, a Pro line.
// The gate answers before any upstream call, and a granted answer is cached
// only in the subscriber's own browser, never at the edge.
export async function GET(request, { params }) {
  const cui = String(params.cui || '').replace(/^ro/i, '')
  if (!/^\d{2,10}$/.test(cui)) {
    return NextResponse.json({ success: false, error: 'CUI invalid' }, { status: 400, headers: noStore })
  }
  const refused = await proGate.requirePro(request, {
    flag: 'company-history',
    message: 'Istoricul lună de lună al firmei este inclus în Pro.',
  })
  if (refused) return refused
  try {
    const data = await companyApi(`company/${cui}/history`)
    if (!data) {
      return NextResponse.json({ success: false, error: 'Firma nu apare în registrul comerțului.' }, { status: 404, headers: noStore })
    }
    return NextResponse.json({ success: true, data }, { headers: { 'Cache-Control': 'private, max-age=3600' } })
  } catch (e) {
    if (!(e instanceof UpstreamError)) throw e
    console.error(`history ${cui} upstream failure:`, e.message)
    return NextResponse.json(
      { success: false, error: 'Istoricul nu poate fi citit acum. Încearcă din nou în câteva minute.' },
      { status: 502, headers: noStore }
    )
  }
}
