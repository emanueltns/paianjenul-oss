import { NextResponse } from 'next/server'
import { requirePro } from '@/lib/server/pro-gate'
import { SHEET_COLUMNS, sheetRows } from '@/lib/server/sanctions-bulk'
import { workbook, xlsxResponse } from '@/lib/server/xlsx'

export const dynamic = 'force-dynamic'

const GATE = { flag: 'bulk-sanctions', message: 'Exportul Excel al verificării sancțiunilor este inclus în Pro.' }

// POST /api/sanctions/bulk/xlsx  body: { rows, builtAt, checkedAt }, the
// results the page already holds -> .xlsx. Screening 500 firms again only
// to write the file would double the load on the data server.
export async function POST(request) {
  const refused = await requirePro(request, GATE)
  if (refused) return refused
  const body = await request.json().catch(() => null)
  const rows = sheetRows(body?.rows, body || {})
  if (!rows.length) {
    return NextResponse.json({ success: false, error: 'Niciun rezultat de exportat.' }, { status: 400, headers: { 'Cache-Control': 'no-store' } })
  }
  const day = new Date().toISOString().slice(0, 10)
  return xlsxResponse(await workbook({ sheet: 'Sanctiuni', columns: SHEET_COLUMNS, rows }), `sanctiuni-${day}.xlsx`)
}
