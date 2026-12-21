// The one .xlsx writer behind every Pro export (explore results, bulk
// sanctions), so the files look alike and only this file knows ExcelJS.
// Cells are written as values, never formulas, so a firm named "=HYPERLINK(...)"
// stays text when the file is opened.
const ExcelJS = require('exceljs')

// columns: [{ header, key, width? }]; rows: plain objects keyed by `key`.
async function workbook({ sheet, columns, rows }) {
  const wb = new ExcelJS.Workbook()
  wb.creator = 'paianjenul.ro'
  const ws = wb.addWorksheet(sheet)
  ws.columns = columns.map(c => ({ header: c.header, key: c.key, width: c.width || Math.max(10, c.header.length + 2) }))
  ws.getRow(1).font = { bold: true }
  ws.views = [{ state: 'frozen', ySplit: 1 }]
  ws.addRows(rows)
  return Buffer.from(await wb.xlsx.writeBuffer())
}

function xlsxResponse(buffer, filename) {
  return new Response(buffer, {
    headers: {
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': `attachment; filename="${filename.replace(/[^\w.-]+/g, '-')}"`,
      'Cache-Control': 'private, no-store',
    },
  })
}

module.exports = { workbook, xlsxResponse }
