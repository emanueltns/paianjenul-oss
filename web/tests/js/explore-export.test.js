// node --test tests/js/*.test.js
//
// The explore export pages the data server's advanced search into one file.
// These pin the paging against the server's own clamps, the columns, and that
// a sole trader's CNP never reaches the sheet. Every id below is made up.
const test = require('node:test')
const assert = require('node:assert')
const ExcelJS = require('exceljs')
const { PAGE, COLUMNS, ExportTooSlow, exploreParams, collectRows, sheetRows, exportFilename } = require('../../lib/server/explore-export')
const { workbook } = require('../../lib/server/xlsx')

// 13 digits, but 99 is not a birth month, so this cannot be an issued CNP.
const CNP = 1999999999999

const firm = i => ({
  name: `FIRMA ${i} SRL`, cui: 1000000 + i, county: 'Cluj', locality: 'Cluj-Napoca', legalForm: 'SRL',
  statusLabel: 'În funcțiune', caen: '6201', turnover: 1_000_000 - i, employees: 10, netResult: 5000,
})

// Same contract as paianjenul-api search_advanced: limit capped at 100, an
// offset past 5000 silently read as 5000, hasMore = a row beyond the page.
function fakeApi(total, { year = 2025 } = {}) {
  const all = Array.from({ length: total }, (_, i) => firm(i))
  const calls = []
  const fetchPage = async (offset, limit) => {
    calls.push({ offset, limit })
    const lim = Math.max(1, Math.min(limit, 100))
    const off = Math.min(Math.max(offset, 0), 5000)
    const slice = all.slice(off, off + lim + 1)
    return { rows: slice.slice(0, lim), year, hasMore: slice.length > lim, offset: off }
  }
  return { fetchPage, calls }
}

test('a result under the cap comes back whole, one page after another', async () => {
  const api = fakeApi(237)
  const out = await collectRows(api.fetchPage, { max: 5000 })
  assert.strictEqual(out.rows.length, 237)
  assert.strictEqual(out.capped, false)
  assert.strictEqual(out.year, 2025)
  assert.deepStrictEqual(api.calls.map(c => c.offset), [0, 100, 200])
  assert.ok(api.calls.every(c => c.limit === PAGE))
})

test('a result over the cap stops at 5000 and says it was cut', async () => {
  const api = fakeApi(7000)
  const out = await collectRows(api.fetchPage, { max: 5000 })
  assert.strictEqual(out.rows.length, 5000)
  assert.strictEqual(out.capped, true)
  assert.strictEqual(new Set(out.rows.map(r => r.cui)).size, 5000)
  assert.strictEqual(Math.max(...api.calls.map(c => c.offset)), 4900)
  assert.strictEqual(api.calls.length, 50)
})

test('exactly the cap is not reported as cut', async () => {
  const out = await collectRows(fakeApi(5000).fetchPage, { max: 5000 })
  assert.strictEqual(out.rows.length, 5000)
  assert.strictEqual(out.capped, false)
})

test('the last page asks only for what the cap leaves', async () => {
  const api = fakeApi(1000)
  const out = await collectRows(api.fetchPage, { max: 250 })
  assert.strictEqual(out.rows.length, 250)
  assert.deepStrictEqual(api.calls, [{ offset: 0, limit: 100 }, { offset: 100, limit: 100 }, { offset: 200, limit: 50 }])
})

test('an empty result is one call and no rows', async () => {
  const api = fakeApi(0)
  const out = await collectRows(api.fetchPage, { max: 5000 })
  assert.deepStrictEqual(out.rows, [])
  assert.strictEqual(out.capped, false)
  assert.strictEqual(api.calls.length, 1)
})

test('a firm repeated across a page edge is kept once', async () => {
  const pages = [
    { rows: [firm(1), firm(2)], hasMore: true, year: 2024 },
    { rows: [firm(2), firm(3)], hasMore: false, year: 2024 },
  ]
  const out = await collectRows(async offset => pages[offset / PAGE], { max: 5000 })
  assert.deepStrictEqual(out.rows.map(r => r.cui), [1000001, 1000002, 1000003])
})

test('a page that fails is asked once more', async () => {
  const api = fakeApi(150)
  let failures = 1
  const flaky = async (offset, limit) => {
    if (offset === 100 && failures-- > 0) throw new Error('upstream 502')
    return api.fetchPage(offset, limit)
  }
  const out = await collectRows(flaky, { max: 5000, retryDelay: 0 })
  assert.strictEqual(out.rows.length, 150)
})

test('a page that fails twice fails the whole export', async () => {
  const api = fakeApi(150)
  const broken = async (offset, limit) => {
    if (offset === 100) throw new Error('upstream 502')
    return api.fetchPage(offset, limit)
  }
  await assert.rejects(collectRows(broken, { max: 5000, retryDelay: 0 }), /upstream 502/)
})

test('an export past its deadline stops instead of running on', async () => {
  let t = 0
  const api = fakeApi(1000)
  const slow = async (offset, limit) => { t += 30_000; return api.fetchPage(offset, limit) }
  await assert.rejects(collectRows(slow, { max: 5000, deadline: 80_000, now: () => t }), ExportTooSlow)
  assert.strictEqual(api.calls.length, 3)
})

test('a page that fails after the deadline is not asked again', async () => {
  let t = 0
  let calls = 0
  const timesOut = async () => { calls += 1; t = 95_000; throw new Error('upstream timeout') }
  await assert.rejects(collectRows(timesOut, { max: 5000, deadline: 80_000, retryDelay: 0, now: () => t }), ExportTooSlow)
  assert.strictEqual(calls, 1)
})

test('only the table filters go upstream, never the caller paging', () => {
  const { params } = exploreParams(new URLSearchParams('county=Cluj&caen=62&minTurnover=100000&maxEmployees=5&year=2024&sort=employees&order=ASC&limit=99999&offset=4000&x=1'))
  assert.deepStrictEqual(Object.fromEntries(params), {
    county: 'Cluj', caen: '62', minTurnover: '100000', maxEmployees: '5', year: '2024', sort: 'employees', order: 'asc',
  })
  assert.deepStrictEqual(Object.fromEntries(exploreParams(new URLSearchParams('')).params), { sort: 'turnover' })
})

test('a bad filter is refused, not dropped', () => {
  for (const qs of ['caen=abc', 'caen=12345', 'minTurnover=-5', 'maxEmployees=1e3', 'year=1999', 'sort=cui', 'order=up', `county=${'x'.repeat(41)}`]) {
    assert.ok(exploreParams(new URLSearchParams(qs)).error, qs)
  }
})

test('rows become sheet rows with the year, the figures and lei per employee', () => {
  const [r] = sheetRows([{ ...firm(1), turnover: 1_000_000, employees: 3, netResult: -2500, caen: '0111' }], 2024)
  assert.deepStrictEqual(r, {
    name: 'FIRMA 1 SRL', cui: 1000001, county: 'Cluj', locality: 'Cluj-Napoca', legalForm: 'SRL', status: 'În funcțiune',
    caen: '0111', year: 2024, turnover: 1_000_000, netResult: -2500, employees: 3, turnoverPerEmployee: 333333,
  })
  const [empty] = sheetRows([{ ...firm(2), turnover: null, employees: 0, netResult: null }], 2024)
  assert.strictEqual(empty.turnoverPerEmployee, null)
  assert.strictEqual(empty.turnover, null)
})

test('a sole trader keeps its row and loses its CNP, while big turnovers stay', async () => {
  const rows = sheetRows([{ ...firm(1), cui: CNP, name: 'POPESCU ION PF' }, { ...firm(2), turnover: 29919900100 }], 2025)
  const buf = await workbook({ sheet: 'Firme', columns: COLUMNS, rows })
  const wb = new ExcelJS.Workbook()
  await wb.xlsx.load(buf)
  const ws = wb.getWorksheet('Firme')
  assert.deepStrictEqual(ws.getRow(1).values.slice(1), COLUMNS.map(c => c.header))
  assert.strictEqual(ws.rowCount, 3)
  assert.strictEqual(ws.getCell('A2').value, 'POPESCU ION PF')
  assert.strictEqual(ws.getCell('B2').value, 'CNP ascuns')
  assert.strictEqual(ws.getCell('I3').value, 29919900100)
  const ids = []
  ws.getColumn(2).eachCell(c => ids.push(String(c.value)))
  assert.ok(ids.every(v => !/^\d{11,}$/.test(v)), ids.join(','))
})

test('the file name says what was filtered, without diacritics', () => {
  assert.strictEqual(exportFilename(new URLSearchParams('county=Timiş&caen=62'), 2025), 'firme-timis-caen-62-2025.xlsx')
  assert.strictEqual(exportFilename(new URLSearchParams(''), 2024), 'firme-romania-2024.xlsx')
})
