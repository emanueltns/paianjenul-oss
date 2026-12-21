// node --test tests/js/*.test.js
const test = require('node:test')
const assert = require('node:assert')
const ExcelJS = require('exceljs')
const { workbook, xlsxResponse } = require('../../lib/server/xlsx')

const columns = [{ header: 'CUI', key: 'cui' }, { header: 'Firmă', key: 'name' }, { header: 'Cifră de afaceri', key: 'turnover' }]

test('writes a real workbook with the header row and every row', async () => {
  const buf = await workbook({ sheet: 'Firme', columns, rows: [
    { cui: 14399840, name: 'ȘTEFĂNESCU ȚESĂTORIE SRL', turnover: 1250000 },
    { cui: 1590082, name: 'OMV PETROM SA', turnover: null },
  ] })
  assert.strictEqual(buf.subarray(0, 2).toString(), 'PK')
  const wb = new ExcelJS.Workbook()
  await wb.xlsx.load(buf)
  const ws = wb.getWorksheet('Firme')
  assert.deepStrictEqual(ws.getRow(1).values.slice(1), ['CUI', 'Firmă', 'Cifră de afaceri'])
  assert.strictEqual(ws.rowCount, 3)
  assert.strictEqual(ws.getCell('B2').value, 'ȘTEFĂNESCU ȚESĂTORIE SRL')
  assert.strictEqual(ws.getCell('C2').value, 1250000)
})

test('a firm name that looks like a formula stays text', async () => {
  const buf = await workbook({ sheet: 'Firme', columns, rows: [{ cui: 1, name: '=HYPERLINK("http://x","y")', turnover: 0 }] })
  const wb = new ExcelJS.Workbook()
  await wb.xlsx.load(buf)
  const cell = wb.getWorksheet('Firme').getCell('B2')
  assert.strictEqual(cell.type, ExcelJS.ValueType.String)
  assert.strictEqual(cell.formula, undefined)
})

test('the download is private and its name cannot break the header', async () => {
  const res = xlsxResponse(Buffer.from('PK'), 'firme "CJ"\r\n.xlsx')
  assert.strictEqual(res.headers.get('cache-control'), 'private, no-store')
  assert.strictEqual(res.headers.get('content-disposition'), 'attachment; filename="firme-CJ-.xlsx"')
})
