import { NextResponse } from 'next/server'
import { requirePro } from '@/lib/server/pro-gate'
import { MAX_CUIS, parseCuiList, screenCuis } from '@/lib/server/sanctions-bulk'

export const dynamic = 'force-dynamic'

const GATE = { flag: 'bulk-sanctions', message: 'Verificarea sancțiunilor pe o listă de CUI-uri este inclusă în Pro.' }

const reply = (status, body) => NextResponse.json(body, { status, headers: { 'Cache-Control': 'no-store' } })

// POST /api/sanctions/bulk  body: { cuis: [...] } (max 500)
// -> { success, data: { rows, totals, builtAt, lists, checkedAt } }
// The page sends its list in chunks of 50 so it can show progress; one call
// may carry the whole 500. Entries that are not CUIs refuse the request with
// the list of them, so nothing is screened from a list the caller must fix.
export async function POST(request) {
  const refused = await requirePro(request, GATE)
  if (refused) return refused
  const body = await request.json().catch(() => null)
  const input = body?.cuis
  if (!Array.isArray(input) && typeof input !== 'string') {
    return reply(400, { success: false, error: 'Trimite lista în câmpul cuis.' })
  }
  const { cuis, invalid } = parseCuiList(input)
  if (invalid.length) {
    return reply(400, { success: false, error: `Nu sunt CUI-uri: ${invalid.slice(0, 20).join(', ')}`, invalid: invalid.slice(0, 100) })
  }
  if (!cuis.length) return reply(400, { success: false, error: 'Lista nu conține niciun CUI.' })
  if (cuis.length > MAX_CUIS) {
    return reply(400, { success: false, error: `Cel mult ${MAX_CUIS} CUI-uri pe cerere; lista are ${cuis.length}.` })
  }
  return reply(200, { success: true, data: await screenCuis(cuis) })
}
