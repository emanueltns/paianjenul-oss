// node --test tests/js/*.test.js
//
// Bulk sanctions screening: the list parsing, the 500 cap, the status of each
// firm, that a failure never reads as clean, the concurrency ceiling, and
// that a batch never reaches the assistants' daily allowance. Every name and
// id below is made up; none is seeded from the register or the lists.
const test = require('node:test')
const assert = require('node:assert')

const stub = (rel, exports) => {
  const path = require.resolve(rel)
  require.cache[path] = { id: path, filename: path, loaded: true, exports }
}

class UpstreamError extends Error {}
let companies = {}
let listed = {}
let failing = new Set()
let delayMs = 0
const calls = []
let inFlight = 0
let maxInFlight = 0
stub('../../lib/server/upstream', {
  UpstreamError,
  ANAF_BASE: 'http://stub',
  anafAuthHeaders: () => ({}),
  viesCheck: async () => { throw new Error('bulk screening must not ask VIES') },
  companyApi: async p => {
    calls.push(p)
    inFlight += 1
    maxInFlight = Math.max(maxInFlight, inFlight)
    try {
      if (delayMs) await new Promise(resolve => setTimeout(resolve, delayMs))
      if (failing.has(p)) throw new UpstreamError('upstream 502')
      if (p.startsWith('company/')) return companies[p.slice(8)] ?? null
      if (p.startsWith('sanctions/search?')) {
        const q = new URLSearchParams(p.split('?')[1]).get('q')
        return { matches: listed[q] || [], builtAt: '2026-10-26T05:20:38Z', lists: { EU: 1, UN: 1, OFAC: 1 } }
      }
      throw new Error(`unstubbed upstream path: ${p}`)
    } finally {
      inFlight -= 1
    }
  },
})
let mongoAsked = 0
stub('../../lib/server/mongo', { connectToMongo: async () => { mongoAsked += 1; throw new Error('bulk screening must not reach Mongo') } })

const bulk = require('../../lib/server/sanctions-bulk')

const firm = (name, ...admins) => ({ name, onrcStatusLabel: 'În funcțiune', administrators: admins.map(a => ({ name: a, role: 'Administrator' })) })
const hit = (name, score, extra = {}) => ({ list: 'OFAC', ref: 'SDN-0001', kind: 'entity', program: 'TEST', name, matchedName: name, score, ...extra })
const sanctionCalls = () => calls.filter(p => p.startsWith('sanctions/'))

test.beforeEach(() => {
  companies = {}
  listed = {}
  failing = new Set()
  delayMs = 0
  calls.length = 0
  maxInFlight = 0
  mongoAsked = 0
})

test('a pasted list reads RO prefixes, commas, semicolons and new lines, once per firm', () => {
  const { cuis, invalid } = bulk.parseCuiList('RO 1234567\nro7654321, 1234567;  99\n\n12abc 1999999999999')
  assert.deepStrictEqual(cuis, [1234567, 7654321, 99])
  assert.deepStrictEqual(invalid, ['12abc', '1999999999999'])
})

test('an array of entries parses the same way and refuses a 13-digit id', () => {
  const { cuis, invalid } = bulk.parseCuiList(['RO 1234567', 7654321, ' 1234567 ', '', '1999999999999'])
  assert.deepStrictEqual(cuis, [1234567, 7654321])
  assert.deepStrictEqual(invalid, ['1999999999999'])
})

test('more than 500 firms is refused before any upstream call', async () => {
  const many = Array.from({ length: bulk.MAX_CUIS + 1 }, (_, i) => String(1000000 + i))
  const res = await bulk.checkSanctionsBulk({ cuis: many })
  assert.strictEqual(res.ok, false)
  assert.strictEqual(res.code, 'bad_input')
  await assert.rejects(bulk.screenCuis(many.map(Number)), RangeError)
  assert.strictEqual(calls.length, 0)
})

test('exactly 500 firms is accepted', async () => {
  const many = Array.from({ length: bulk.MAX_CUIS }, (_, i) => 1000000 + i)
  const res = await bulk.screenCuis(many)
  assert.strictEqual(res.rows.length, bulk.MAX_CUIS)
  assert.strictEqual(res.totals.not_found, bulk.MAX_CUIS)
})

test('each firm reads match, possible, clean, not found or error', async () => {
  companies = {
    11: firm('EXEMPLU LISTAT SRL', 'ION NEREAL'),
    22: firm('ALTA FIRMA NEREALA SRL', 'MARIA INVENTATA'),
    33: firm('FIRMA CURATA NEREALA SRL', 'DAN FICTIV'),
    55: firm('FIRMA CU EROARE SRL', 'ANA EROARE'),
  }
  listed = {
    'EXEMPLU LISTAT SRL': [hit('EXEMPLU LISTAT S.R.L.', 1, { cuis: ['11'] })],
    'MARIA INVENTATA': [hit('INVENTATA, Maria Elena', 0.67, { kind: 'person', list: 'EU', ref: 'EU.1.1' })],
  }
  failing = new Set(['company/44', `sanctions/search?q=${encodeURIComponent('ANA EROARE')}&limit=5`])
  const res = await bulk.screenCuis([11, 22, 33, 44, 55, 66])
  const status = Object.fromEntries(res.rows.map(r => [r.cui, r.status]))
  assert.deepStrictEqual(status, { 11: 'match', 22: 'possible', 33: 'clean', 44: 'error', 55: 'error', 66: 'not_found' })
  assert.deepStrictEqual(res.totals, { match: 1, possible: 1, clean: 1, not_found: 1, error: 2 })
  const exact = res.rows[0].hits[0]
  assert.deepStrictEqual(
    { who: exact.who, subject: exact.subject, list: exact.list, ref: exact.ref, entry: exact.entry, exact: exact.exact, confirmed: exact.confirmed, reason: exact.reason },
    { who: 'EXEMPLU LISTAT SRL', subject: 'firm', list: 'OFAC', ref: 'SDN-0001', entry: 'EXEMPLU LISTAT S.R.L.', exact: true, confirmed: true, reason: 'CUI confirmat de listă' },
  )
  const person = res.rows[1].hits[0]
  assert.deepStrictEqual({ who: person.who, role: person.role, subject: person.subject, exact: person.exact, reason: person.reason },
    { who: 'MARIA INVENTATA', role: 'Administrator', subject: 'person', exact: false, reason: 'nume asemănător (scor 0,67)' })
  assert.deepStrictEqual(res.rows[4].hits, [], 'a firm with an unscreened name carries no partial result')
  assert.strictEqual(res.builtAt, '2026-10-26T05:20:38Z')
})

test('a match needs the firm\'s CUI on the entry: a namesake, no CUI or a person stays possible, with the reason', async () => {
  companies = {
    11: firm('EXEMPLU LISTAT SRL'),
    12: firm('EXEMPLU LISTAT SRL', 'ION OMONIM'),
    13: firm('FARA COD NEREALA SRL'),
    14: firm('RASPUNS VECHI NEREALA SRL'),
    15: firm('NUME NOU NEREALA SRL'),
  }
  listed = {
    'EXEMPLU LISTAT SRL': [hit('EXEMPLU LISTAT S.R.L.', 1, { cuis: ['RO11'] })],
    'ION OMONIM': [hit('OMONIM, Ion', 1, { kind: 'person', cuis: ['12'] })],
    'FARA COD NEREALA SRL': [hit('FARA COD NEREALA S.R.L.', 1, { cuis: [] })],
    'RASPUNS VECHI NEREALA SRL': [hit('RASPUNS VECHI NEREALA S.R.L.', 1)],
    'NUME NOU NEREALA SRL': [hit('NUME NEREALA SRL', 0.67, { cuis: ['15'] })],
  }
  const { rows, totals } = await bulk.screenCuis([11, 12, 13, 14, 15])
  const by = Object.fromEntries(rows.map(r => [r.cui, { status: r.status, reasons: r.hits.map(h => h.reason) }]))
  assert.deepStrictEqual(by, {
    11: { status: 'match', reasons: ['CUI confirmat de listă'] },
    12: { status: 'possible', reasons: ['nume identic, CUI diferit în listă (11)', 'nume identic, identitate neconfirmată'] },
    13: { status: 'possible', reasons: ['nume identic, lista nu dă CUI'] },
    14: { status: 'possible', reasons: ['nume identic, CUI neverificat'] },
    15: { status: 'match', reasons: ['CUI confirmat de listă'] },
  })
  assert.deepStrictEqual(totals, { match: 2, possible: 3, clean: 0, not_found: 0, error: 0 })
  const text = bulk.bulkText({ rows, totals, builtAt: null })
  assert.match(text, /PE LISTĂ, CUI CONFIRMAT: EXEMPLU LISTAT SRL \(CUI 11\)/)
  assert.match(text, /POSIBILĂ POTRIVIRE: EXEMPLU LISTAT SRL \(CUI 12\): firma: EXEMPLU LISTAT S\.R\.L\. \(OFAC, TEST, ref SDN-0001\), nume identic, CUI diferit în listă \(11\)/)
  const sheet = bulk.sheetRows(rows)
  assert.deepStrictEqual(sheet.filter(r => r.cui === 12).map(r => [r.status, r.reason]), [
    ['Posibilă potrivire', 'nume identic, CUI diferit în listă (11)'],
    ['Posibilă potrivire', 'nume identic, identitate neconfirmată'],
  ])
})

test('a person on several listed firms is asked once, placeholders never', async () => {
  companies = {
    11: firm('PRIMA NEREALA SRL', 'ION COMUN', 'FARA REPREZENTANT'),
    22: firm('A DOUA NEREALA SRL', 'Ion  Comun'),
  }
  await bulk.screenCuis([11, 22])
  assert.deepStrictEqual(sanctionCalls().map(p => new URLSearchParams(p.split('?')[1]).get('q')).sort(),
    ['A DOUA NEREALA SRL', 'ION COMUN', 'PRIMA NEREALA SRL'])
})

test('a board past the cap says how many names it left out', async () => {
  const admins = Array.from({ length: bulk.MAX_NAMES_PER_FIRM + 4 }, (_, i) => `PERSOANA NEREALA ${String.fromCharCode(65 + (i % 26))}${String.fromCharCode(65 + Math.floor(i / 26))}`)
  companies = { 11: firm('FIRMA MARE NEREALA SA', ...admins) }
  const [row] = (await bulk.screenCuis([11])).rows
  assert.strictEqual(row.screened, bulk.MAX_NAMES_PER_FIRM)
  assert.strictEqual(row.skipped, 5)
})

test('never more than the concurrency cap of upstream calls in flight', async () => {
  delayMs = 5
  for (let i = 0; i < 40; i++) companies[1000 + i] = firm(`FIRMA NEREALA ${i} SRL`, `PERSOANA NEREALA ${i}`)
  await bulk.screenCuis(Object.keys(companies).map(Number))
  assert.strictEqual(maxInFlight, bulk.CONCURRENCY)
  assert.strictEqual(calls.length, 40 * 3)
})

test('a batch never touches the daily allowance: no database, only registry and list reads', async () => {
  companies = { 11: firm('EXEMPLU LISTAT SRL', 'ION NEREAL') }
  listed = { 'EXEMPLU LISTAT SRL': [hit('EXEMPLU LISTAT S.R.L.', 1)] }
  const res = await bulk.checkSanctionsBulk({ cuis: ['RO11'] })
  assert.strictEqual(res.ok, true)
  assert.strictEqual(mongoAsked, 0)
  assert.ok(calls.length > 0)
  assert.ok(calls.every(p => p.startsWith('company/') || p.startsWith('sanctions/search?')), calls.join(' '))
  assert.strictEqual(bulk.screenCuis.length, 1, 'screenCuis takes the list alone, no db or user')
})

test('the assistant text names totals and flagged firms only, with the caveat', async () => {
  companies = {
    11: firm('EXEMPLU LISTAT SRL', 'ION NEREAL'),
    33: firm('FIRMA CURATA NEREALA SRL', 'DAN FICTIV'),
  }
  listed = { 'ION NEREAL': [hit('NEREAL, Ion', 1, { kind: 'person' })] }
  const res = await bulk.checkSanctionsBulk({ cuis: '11, 33, abc' })
  assert.match(res.text, /^Am verificat 2 firme/)
  assert.match(res.text, /Pe listă, cu CUI confirmat: 0\. Posibile potriviri: 1\. Fără potrivire: 1\./)
  assert.match(res.text, /POSIBILĂ POTRIVIRE: EXEMPLU LISTAT SRL \(CUI 11\): ION NEREAL \(Administrator\): NEREAL, Ion \(OFAC, TEST, ref SDN-0001\), nume identic, identitate neconfirmată/)
  assert.doesNotMatch(res.text, /FIRMA CURATA/)
  assert.match(res.text, /nu sunt CUI-uri: abc/)
  assert.match(res.text, /doar când intrarea de pe listă are CUI-ul ei/)
  assert.deepStrictEqual(res.data.invalid, ['abc'])
})

test('an empty list is a bad input, not an empty answer', async () => {
  const res = await bulk.checkSanctionsBulk({ cuis: ' , ;' })
  assert.strictEqual(res.ok, false)
  assert.strictEqual(res.code, 'bad_input')
})

test('the sheet keeps only known fields, one line per hit, one for a clean firm', () => {
  const rows = bulk.sheetRows([
    { cui: 11, name: 'EXEMPLU LISTAT SRL', state: 'Radiată', status: 'match', evil: '=CMD()',
      hits: [{ who: 'EXEMPLU LISTAT SRL', list: 'OFAC', ref: 'SDN-0001', entry: 'EXEMPLU LISTAT S.R.L.', score: 1, reason: 'CUI confirmat de listă', extra: 'x' },
        { who: 'ION NEREAL', role: 'Administrator', list: 'EU', ref: 'EU.1.1', entry: 'NEREAL, Ion', score: '0.67' }] },
    { cui: '33', name: 'FIRMA CURATA NEREALA SRL', status: 'clean', hits: [] },
    { cui: '1999999999999', name: 'CNP', status: 'clean' },
    { cui: 44, name: 'STARE NECUNOSCUTA', status: 'bogus' },
    { cui: 55, name: 'N'.repeat(500), status: 'error' },
  ], { builtAt: '2026-10-26T05:20:38Z', checkedAt: '2026-10-26T13:00:00Z' })
  assert.strictEqual(rows.length, 4)
  assert.deepStrictEqual(Object.keys(rows[0]).sort(), bulk.SHEET_COLUMNS.map(c => c.key).sort())
  assert.strictEqual(rows[0].status, 'Pe listă, CUI confirmat')
  assert.strictEqual(rows[0].reason, 'CUI confirmat de listă')
  assert.strictEqual(rows[1].score, 0.67)
  assert.strictEqual(rows[1].reason, '')
  assert.strictEqual(rows[2].status, 'Fără potrivire')
  assert.strictEqual(rows[2].who, undefined)
  assert.strictEqual(rows[3].name.length, 200)
  assert.ok(rows.every(r => !('evil' in r) && !('extra' in r)))
  assert.deepStrictEqual(bulk.sheetRows('nope'), [])
})

test('the assistant tool is Pro and follows the bulk-sanctions switch', () => {
  assert.strictEqual(bulk.TOOL.name, 'check_sanctions_bulk')
  assert.strictEqual(bulk.TOOL.plan, 'pro')
  assert.strictEqual(bulk.TOOL.flag, 'bulk-sanctions')
  assert.strictEqual(bulk.TOOL.inputSchema.properties.cuis.maxItems, bulk.MAX_CUIS)
})

// lookup.js will require this module at its top to register the tool; inside
// that cycle lookup's exports are still the empty object it starts with.
test('loading from inside a half-loaded lookup.js still works once lookup finishes', () => {
  const lookupPath = require.resolve('../../lib/server/lookup')
  const bulkPath = require.resolve('../../lib/server/sanctions-bulk')
  require(lookupPath)
  const savedLookup = require.cache[lookupPath]
  const savedBulk = require.cache[bulkPath]
  delete require.cache[bulkPath]
  require.cache[lookupPath] = { id: lookupPath, filename: lookupPath, loaded: false, exports: {} }
  const early = require(bulkPath)
  require.cache[lookupPath] = savedLookup
  try {
    assert.deepStrictEqual(early.parseCuiList('RO 1234567').cuis, [1234567])
  } finally {
    require.cache[bulkPath] = savedBulk
  }
})
