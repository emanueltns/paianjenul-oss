import proGate from '@/lib/server/pro-gate'
import { companyApi, UpstreamError } from '@/lib/server/upstream'
import { workbook, xlsxResponse } from '@/lib/server/xlsx'
import exploreExport from '@/lib/server/explore-export'
import accounts from '@/lib/server/accounts'
import { connectToMongo } from '@/lib/server/mongo'
import limits from '@/lib/server/plan-limits'

export const dynamic = 'force-dynamic'
// A GET-only route handler keeps every fetch in Next's data cache for good
// (the catch-all escapes that only because it also exports POST), which
// would freeze the feature switch and hand out stale rows.
export const fetchCache = 'force-no-store'

// The data server reads no page past offset 5000.
const MAX_ROWS = 5000
// Cloudflare drops an origin answer after 100 s; the last page asked before
// this deadline still has its own 15 s upstream timeout to finish in.
const DEADLINE_MS = 80_000

const fail = (error, status) => Response.json({ success: false, error }, { status, headers: { 'Cache-Control': 'no-store' } })

// GET /api/export/explore?county=&caen=&year=&sort=&order=&minTurnover=...
// The whole filtered explore result as .xlsx, the same filters the table sends.
export async function GET(request) {
  const refused = await proGate.requirePro(request, { flag: 'xlsx-export', message: 'Exportul Excel al explorării avansate este inclus în Pro.' })
  if (refused) return refused

  const { params, error } = exploreExport.exploreParams(new URL(request.url).searchParams)
  if (error) return fail(error, 400)

  let db, user, left
  try {
    db = await connectToMongo()
    user = (await accounts.resolveEntitlement(db, request)).user
    left = await limits.rowsLeft(db, user)
  } catch (err) {
    console.error('explore export budget lookup failed:', err.message)
    return fail('Contul nu poate fi verificat acum. Încearcă din nou în câteva minute.', 503)
  }
  if (left <= 0) return fail(limits.monthlyRowsText(), 429)

  const started = Date.now()
  let result
  try {
    result = await exploreExport.collectRows(async (offset, limit) => {
      const page = await companyApi(`search/advanced?${params}&limit=${limit}&offset=${offset}`)
      if (!page) throw new UpstreamError('no page')
      return page
    }, { max: Math.min(MAX_ROWS, left), deadline: started + DEADLINE_MS })
  } catch (e) {
    if (e instanceof exploreExport.ExportTooSlow) {
      console.warn(`explore export over ${DEADLINE_MS} ms: ${params}`)
      return fail('Exportul durează prea mult. Restrânge filtrele și încearcă din nou.', 504)
    }
    console.error('explore export failed:', e.message)
    return fail('Indexul nu răspunde acum. Încearcă din nou în câteva minute.', 502)
  }

  await limits.chargeRows(db, user, result.rows.length).catch(err => console.error('explore export charge failed:', err.message))
  const buffer = await workbook({ sheet: 'Firme', columns: exploreExport.COLUMNS, rows: exploreExport.sheetRows(result.rows, result.year) })
  console.log(`explore export: ${result.rows.length} rows in ${Date.now() - started} ms`)
  const res = xlsxResponse(buffer, exploreExport.exportFilename(params, result.year))
  res.headers.set('X-Export-Rows', String(result.rows.length))
  res.headers.set('X-Export-Capped', result.capped ? '1' : '0')
  res.headers.set('X-Export-Budget', result.capped && left < MAX_ROWS && result.rows.length >= left ? '1' : '0')
  return res
}
