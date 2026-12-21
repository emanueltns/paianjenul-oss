// The explore table as one whole file: the filters the table was built from,
// paged out of the data server's advanced search. The route owns the plan
// gate and the row cap; this file owns the paging and the columns.
const { maskCui, CUI_HIDDEN } = require('./lookup')

// The data server's own limits (paianjenul-api search_advanced): a page holds
// at most 100 rows, and an offset past 5000 is silently read as 5000, so a
// page beyond it would repeat the last one instead of failing.
const PAGE = 100
const OFFSET_CAP = 5000
const ADV_SORTS = ['turnover', 'employees', 'profit', 'name']
const FIGURES = ['minTurnover', 'maxTurnover', 'minEmployees', 'maxEmployees']

class ExportTooSlow extends Error {}

// Only the filters the table sends go upstream; paging is ours. A bad value
// is refused rather than dropped, because dropping a filter would hand back
// a bigger file than the table the caller is looking at.
function exploreParams(search) {
  const get = key => (search.get(key) || '').trim()
  const p = new URLSearchParams()
  const county = get('county')
  if (county) {
    if (county.length > 40) return { error: 'Județ invalid.' }
    p.set('county', county)
  }
  const caen = get('caen')
  if (caen) {
    if (!/^\d{1,4}$/.test(caen)) return { error: 'CAEN: 1 până la 4 cifre.' }
    p.set('caen', caen)
  }
  for (const key of FIGURES) {
    const v = get(key)
    if (!v) continue
    if (!/^\d{1,15}$/.test(v)) return { error: `${key} trebuie să fie un număr întreg pozitiv.` }
    p.set(key, v)
  }
  const year = get('year')
  if (year) {
    if (!/^\d{4}$/.test(year) || Number(year) < 2019 || Number(year) > 2030) return { error: 'An invalid.' }
    p.set('year', year)
  }
  const sort = get('sort') || 'turnover'
  if (!ADV_SORTS.includes(sort)) return { error: `Sortare: una dintre ${ADV_SORTS.join(', ')}.` }
  p.set('sort', sort)
  const order = get('order').toLowerCase()
  if (order) {
    if (order !== 'asc' && order !== 'desc') return { error: 'Ordine: asc sau desc.' }
    p.set('order', order)
  }
  return { params: p }
}

// One page after another: every visitor's search walks the same SQLite file
// on the data server. A page that fails is asked once more, then the whole
// export fails: a silently shorter file would read as the full result.
// The ranking has no tiebreaker, so a firm can sit on both sides of a page
// edge; it is kept once.
async function collectRows(fetchPage, { max, deadline = Infinity, retryDelay = 1500, now = Date.now }) {
  const rows = []
  const seen = new Set()
  let year = null
  let more = true
  for (let offset = 0; more && offset < max && offset <= OFFSET_CAP; offset += PAGE) {
    if (now() > deadline) throw new ExportTooSlow('export deadline passed')
    const limit = Math.min(PAGE, max - offset)
    const page = await fetchPage(offset, limit).catch(async () => {
      if (now() > deadline) throw new ExportTooSlow('export deadline passed')
      await new Promise(r => setTimeout(r, retryDelay))
      return fetchPage(offset, limit)
    })
    year = year ?? page.year ?? null
    const got = page.rows || []
    for (const r of got) {
      if (seen.has(r.cui)) continue
      seen.add(r.cui)
      rows.push(r)
    }
    more = Boolean(page.hasMore) && got.length > 0
  }
  return { rows: rows.slice(0, max), year, capped: more }
}

const COLUMNS = [
  { header: 'Nume', key: 'name', width: 40 },
  { header: 'CUI', key: 'cui', width: 12 },
  { header: 'Județ', key: 'county', width: 14 },
  { header: 'Localitate', key: 'locality', width: 28 },
  { header: 'Formă juridică', key: 'legalForm', width: 14 },
  { header: 'Stare', key: 'status', width: 18 },
  { header: 'CAEN', key: 'caen', width: 8 },
  { header: 'An bilanț', key: 'year', width: 10 },
  { header: 'Cifră de afaceri (lei)', key: 'turnover', width: 20 },
  { header: 'Profit net (lei)', key: 'netResult', width: 18 },
  { header: 'Angajați', key: 'employees', width: 10 },
  { header: 'Cifră de afaceri pe angajat (lei)', key: 'turnoverPerEmployee', width: 22 },
]

// Figures stay numbers so the sheet can sum them; CAEN stays text so 0111
// keeps its leading zero. A sole trader's CNP never reaches the file.
function sheetRows(rows, year) {
  return rows.map(raw => {
    const r = maskCui(raw)
    return {
      name: r.name,
      cui: r.cuiHidden ? CUI_HIDDEN : r.cui,
      county: r.county,
      locality: r.locality,
      legalForm: r.legalForm,
      status: r.statusLabel,
      caen: r.caen == null ? null : String(r.caen),
      year,
      turnover: r.turnover ?? null,
      netResult: r.netResult ?? null,
      employees: r.employees ?? null,
      turnoverPerEmployee: r.employees > 0 && r.turnover != null ? Math.round(r.turnover / r.employees) : null,
    }
  })
}

const slug = s => s.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')

function exportFilename(params, year) {
  const parts = ['firme', slug(params.get('county') || '') || 'romania']
  if (params.get('caen')) parts.push(`caen-${params.get('caen')}`)
  if (year) parts.push(String(year))
  return `${parts.join('-')}.xlsx`
}

module.exports = { PAGE, OFFSET_CAP, COLUMNS, ExportTooSlow, exploreParams, collectRows, sheetRows, exportFilename }
