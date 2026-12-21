// node --test tests/js/*.test.js
//
// The Pro PDF report. These pin that every section names its source and
// retrieval time, that a source which fails or hangs costs its own section
// and nothing else, and that no CNP reaches the page. Every id and name below
// is made up: a fixture must never be seeded from the register.
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const { spawnSync } = require('child_process')
const report = require('../../lib/server/report-pdf')

// 99 is not a birth month, so neither can be an issued CNP.
const CNP = '1999999999999'
const CNP_IN_TEXT = '2999999999998'
const PF = 'PFABCDEFGHIJKLMNOP'
const CUI = 31415926
const NAME = 'ȚESĂTORIA ȘTEFĂNEȘTI MĂGURĂ S.R.L.'
const REG = 'J2015001234083'

const company = {
  cui: CUI, name: NAME, reg: REG, onrcStatusLabel: 'În funcțiune', legalForm: 'SRL', caenCode: '1320',
  address: 'Str. Ștefan cel Mare 12, Iași, Iași', registrationDate: '14/03/2015', euBranches: [],
  fiscal: { found: true, vatRegistered: true, vatSince: '2015-04-01', vatOnCollection: false, splitVat: false, inactive: false, eFactura: true, eFacturaSince: '2024-01-01', checkedAt: '2026-10-24' },
  administrators: [
    { name: 'ȘTEFAN ȚURCANU', role: 'Administrator', personKey: 'k1' },
    { name: 'FARA REPREZENTANT', role: 'Administrator', personKey: 'k0' },
  ],
}
const year = (y, turnover) => ({
  year: y, caen: '1320', caenName: 'Producția de țesături',
  indicators: [{ name: 'Cifra de afaceri neta', value: turnover }, { name: 'Profitul net', value: 1000 }, { name: 'Numar mediu de salariati', value: 9 }],
})

function upstream(over = {}) {
  const routes = {
    [`company/${CUI}`]: company,
    [`company/${CUI}/financials`]: [year(2024, 2350000), year(2025, 11032177463)],
    [`company/${CUI}/courts?limit=10`]: {
      status: 'ok', checkedAt: '2026-10-25', total: 1, upcoming: 0, asPlaintiff: 1, asDefendant: 0,
      cases: [{ number: '55/1285/2024', court: 'Tribunalul Iași', object: `debitor cu CNP ${CNP_IN_TEXT}`, role: 'Creditor', lastRuling: { date: '2024-09-10', solution: 'Respinge cererea' } }],
    },
    [`company/${CUI}/contracts?limit=5`]: { contracts: 0, coverage: { from: '2024Q1', to: '2026Q3' } },
    [`company/${CUI}/history`]: null,
    'search/people?q=%C8%98TEFAN%20%C8%9AURCANU&limit=30': [{
      name: 'ȘTEFAN ȚURCANU', personKey: 'k1', companies: [
        { companyCui: CUI, companyName: NAME, role: 'Administrator' },
        { companyCui: 40112233, companyName: 'MĂGURA TEXTIL S.R.L.', role: 'Asociat unic' },
        { companyCui: Number(CNP), companyName: 'ȚURCANU ȘTEFAN ÎNTREPRINDERE INDIVIDUALĂ', role: 'Titular' },
        { companyCui: PF, companyName: 'ȚURCANU Ș. PFA', role: 'Titular' },
      ],
    }],
    ...over,
  }
  return async path => {
    if (path.startsWith('sanctions/search')) return { matches: [], builtAt: '2026-10-26T05:20:38Z', lists: { EU: 6269, UN: 1007, OFAC: 19471 } }
    if (!(path in routes)) throw new Error(`unexpected path ${path}`)
    const r = routes[path]
    return typeof r === 'function' ? r() : r
  }
}

const vies = async () => ({ cui: CUI, isValid: true, name: NAME, address: 'IAȘI', checkedAt: '2026-10-26T12:00:00Z' })
const flagsOn = async () => ({})
const deps = over => ({ api: upstream(), vies, flags: flagsOn, sectionWaitMs: 200, companyWaitMs: 200, ...over })
const titles = m => m.sections.map(s => s.title)
const sectionOf = (m, title) => m.sections.find(s => s.title === title)

test('every section is there and names its source and retrieval time', async () => {
  const m = report.model(await report.gather(CUI, deps()))
  assert.deepStrictEqual(titles(m), [
    'Identitate', 'Administratori și reprezentanți', 'Situații financiare', 'Stare fiscală și TVA (ANAF)',
    'TVA intracomunitar (VIES)', 'Sancțiuni internaționale', 'Dosare în instanță', 'Contracte publice',
    'Conexiuni prin administratori',
  ])
  for (const s of m.sections) {
    assert.ok(s.ok, `${s.title} should have answered`)
    assert.match(s.sourceLine, /^Sursa: .+\. Preluat la \d{2}\.\d{2}\.\d{4}, \d{2}:\d{2}\.$/)
  }
  assert.strictEqual(m.sources.length, m.sections.length)
  assert.strictEqual(m.firm, NAME)
  assert.strictEqual(sectionOf(m, 'Sancțiuni internaționale').source,
    'Listele consolidate de sancțiuni UE (6.269 intrări), ONU (1.007 intrări) și SUA OFAC (19.471 intrări), versiunea construită la 26.10.2026, 07:20')
})

test('no CNP or sole-trader token reaches the report, and figures and the register number survive', async () => {
  const m = report.model(await report.gather(CUI, deps()))
  const text = JSON.stringify(m)
  assert.ok(!text.includes(CNP), 'a CNP filed as a company id')
  assert.ok(!text.includes(CNP_IN_TEXT), 'a CNP quoted in a court case')
  assert.ok(!text.includes(PF), 'a sole-trader token')
  assert.ok(text.includes('CNP ascuns'))
  assert.ok(text.includes(REG))
  assert.ok(text.includes('11.032.177.463'))
  const links = sectionOf(m, 'Conexiuni prin administratori').blocks[0].list[0]
  assert.match(links, /mai apare la 3 firme: MĂGURA TEXTIL S\.R\.L\. \(CUI 40112233, Asociat unic\)/)
})

test('a source that throws or hangs loses its own section, the rest still answer', async () => {
  const api = upstream({
    [`company/${CUI}/contracts?limit=5`]: () => { throw new Error('upstream 500') },
    [`company/${CUI}/courts?limit=10`]: () => new Promise(() => {}),
  })
  const started = Date.now()
  const m = report.model(await report.gather(CUI, deps({ api, sectionWaitMs: 50 })))
  assert.ok(Date.now() - started < 1000, 'the hanging source must not hold the report')
  for (const title of ['Contracte publice', 'Dosare în instanță']) {
    const s = sectionOf(m, title)
    assert.strictEqual(s.ok, false)
    assert.match(s.blocks[0].text, /^Indisponibil la generare \(\d{2}\.\d{2}\.\d{4}, \d{2}:\d{2}\)/)
    assert.match(s.sourceLine, /^Sursa: /)
  }
  assert.match(sectionOf(m, 'Dosare în instanță').blocks[0].text, /sursa nu a răspuns la timp\.$/)
  assert.match(sectionOf(m, 'Contracte publice').blocks[0].text, /sursa nu a putut fi citită\.$/)
  assert.ok(sectionOf(m, 'Identitate').ok)
  assert.deepStrictEqual(m.sources.find(r => r[0] === 'Contracte publice')[3], 'indisponibil la generare')
})

test('with the company down, the sections that need it degrade and the PDF still renders', async () => {
  const api = upstream({ [`company/${CUI}`]: () => { throw new Error('upstream 502') } })
  const m = report.model(await report.gather(CUI, deps({ api })))
  for (const title of ['Identitate', 'Sancțiuni internaționale', 'Conexiuni prin administratori']) {
    assert.strictEqual(sectionOf(m, title).ok, false, title)
  }
  assert.ok(sectionOf(m, 'Situații financiare').ok)
  assert.strictEqual(m.firm, `CUI ${CUI}`)
  const pdf = await report.render(m)
  assert.strictEqual(pdf.subarray(0, 5).toString(), '%PDF-')
})

test('a switched-off feature leaves its section out, and history shows only once it exists', async () => {
  const off = report.model(await report.gather(CUI, deps({ flags: async () => ({ 'court-cases': false, 'public-contracts': false, 'anaf-status': false }) })))
  assert.ok(!titles(off).includes('Dosare în instanță'))
  assert.ok(!titles(off).includes('Contracte publice'))
  assert.ok(!titles(off).includes('Stare fiscală și TVA (ANAF)'))
  assert.ok(!titles(off).includes('Istoric lunar'), 'a 404 from the history endpoint is skipped')

  const api = upstream({ [`company/${CUI}/history`]: { cui: CUI, name: NAME, reg: REG, months: [
    { month: '2026-10', current: true, baseline: false, changes: [] },
    { month: '2026-09', baseline: false, changes: [
      { field: 'administrators', change: 'added', name: 'ȘTEFAN ȚURCANU', role: 'Administrator' },
      { field: 'administrators', change: 'role', name: 'ANCA ÎNVĂȚĂTORU', from: 'Asociat', to: 'Asociat unic' },
      { field: 'status', from: 'Suspendare temporară', to: 'În funcțiune' },
      { field: 'address', from: 'Iași', to: 'Str. Ștefan cel Mare 12, Iași, Iași' },
    ] },
    { month: '2026-08', baseline: true, changes: [] },
  ] } })
  const m = report.model(await report.gather(CUI, deps({ api })))
  assert.deepStrictEqual(sectionOf(m, 'Istoric lunar').blocks[0].list, [
    '2026-10: nicio schimbare',
    '2026-09: a intrat ȘTEFAN ȚURCANU, Administrator; ANCA ÎNVĂȚĂTORU: rol schimbat din Asociat în Asociat unic; stare: din Suspendare temporară în În funcțiune; adresă: din Iași în Str. Ștefan cel Mare 12, Iași, Iași',
    '2026-08: prima lună arhivată, punctul de pornire',
  ])
})

test('an administrator hidden on request reads by initials, as on the card, not as a firm without one', async () => {
  const api = upstream({
    [`company/${CUI}`]: { ...company, administrators: [{ name: null, initials: 'M. D. E.', role: 'Administrator', hidden: true }] },
    [`company/${CUI}/history`]: { cui: CUI, name: NAME, reg: REG, months: [
      { month: '2026-09', baseline: false, changes: [
        { field: 'administrators', change: 'added', name: null, initials: 'M. D. E.', hidden: true, role: 'Administrator' },
        { field: 'administrators', change: 'role', name: null, initials: 'M. D. E.', hidden: true, from: 'Asociat', to: 'Asociat unic' },
      ] },
    ] },
  })
  const m = report.model(await report.gather(CUI, deps({ api })))
  assert.deepStrictEqual(sectionOf(m, 'Administratori și reprezentanți').blocks, [{ list: ['M. D. E., Administrator'] }])
  assert.deepStrictEqual(sectionOf(m, 'Conexiuni prin administratori').blocks, [{ list: ['M. D. E. (Administrator): legăturile nu apar în raport.'] }])
  assert.deepStrictEqual(sectionOf(m, 'Istoric lunar').blocks[0].list, [
    '2026-09: a intrat M. D. E., Administrator; M. D. E.: rol schimbat din Asociat în Asociat unic',
  ])
  assert.ok(!JSON.stringify(m).includes('null'))
})

test('the PDF is A4 and its text keeps the diacritics', async t => {
  const pdf = await report.render(report.model(await report.gather(CUI, deps())))
  assert.strictEqual(pdf.subarray(0, 5).toString(), '%PDF-')
  assert.match(pdf.toString('latin1'), /\/MediaBox \[0 0 595\.28 841\.89\]/)
  const bin = ['/opt/homebrew/bin/pdftotext', '/usr/bin/pdftotext'].find(p => fs.existsSync(p))
  if (!bin) return t.skip('pdftotext not installed')
  const out = spawnSync(bin, ['-', '-'], { input: pdf, encoding: 'utf8' })
  assert.ok(out.stdout.includes(NAME), 'firm name with ș ț ă')
  assert.ok(out.stdout.includes('Surse'))
  assert.strictEqual((out.stdout.match(/Sursa: /g) || []).length, 9)
  assert.ok(!out.stdout.includes(CNP))
})

test('the file name is plain ASCII and dated by the Romanian calendar', () => {
  assert.strictEqual(report.filename(CUI, new Date('2026-10-26T12:00:00Z')), `raport-paianjenul-${CUI}-2026-10-26.pdf`)
  assert.strictEqual(report.filename(CUI, new Date('2026-10-26T22:30:00Z')), `raport-paianjenul-${CUI}-2026-10-27.pdf`)
})
