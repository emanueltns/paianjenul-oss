// node --test tests/js
const test = require('node:test')
const assert = require('node:assert')
const pc = require('../../lib/server/publicCompany')

const firm = {
  cui: 1590082, name: 'OMV PETROM SA', reg: 'J1997008302407', status: 'În funcțiune',
  legalForm: 'SA', registrationDate: '23/10/1997', county: 'Bucureşti',
  locality: 'Bucureşti Sectorul 1', street: 'Str. CORALILOR 22',
  caen: { code: '0610', label: 'Extracţia petrolului brut' },
  administrators: [{ name: 'POPESCU ION', role: 'Administrator' }],
  financials: [{ year: 2025, turnover: 1000, netResult: -50, employees: 7 }],
  similar: [],
}

test('slug strips diacritics and punctuation', () => {
  assert.strictEqual(pc.slugify('NORDIS HOTEL S.R.L.'), 'NORDIS-HOTEL-S-R-L')
  assert.strictEqual(pc.slugify('ȘTEFĂNESCU ȚESĂTORIE ÎN ÂRGEȘ'), 'STEFANESCU-TESATORIE-IN-ARGES')
  assert.strictEqual(pc.slugify('ŞCOALA ŢARA'), 'SCOALA-TARA')
  assert.ok(pc.slugify('A'.repeat(200)).length <= 80)
})

test('firm path and slug parsing round-trip', () => {
  const path = pc.firmPath(firm.cui, firm.name)
  assert.strictEqual(path, '/firma/1590082-OMV-PETROM-SA')
  assert.strictEqual(pc.parseFirmSlug(path.slice(7)), 1590082)
  assert.strictEqual(pc.parseFirmSlug('1590082'), 1590082)
  assert.strictEqual(pc.parseFirmSlug('abc'), null)
  assert.strictEqual(pc.parseFirmSlug('12x'), null)
})

test('indexing is off unless PUBLIC_FIRMS_INDEX=1, and never for Radiată or sole traders', () => {
  delete process.env.PUBLIC_FIRMS_INDEX
  assert.strictEqual(pc.isIndexable(firm), false)
  process.env.PUBLIC_FIRMS_INDEX = '1'
  assert.strictEqual(pc.isIndexable(firm), true)
  assert.strictEqual(pc.isIndexable({ ...firm, status: 'Radiată' }), false)
  assert.strictEqual(pc.isIndexable({ ...firm, name: 'POP ANA PERSOANĂ FIZICĂ AUTORIZATĂ', legalForm: 'PFA' }), false)
  assert.strictEqual(pc.isIndexable({ ...firm, name: 'POP ANA ÎNTREPRINDERE INDIVIDUALĂ', legalForm: 'II' }), false)
  assert.strictEqual(pc.isIndexable({ ...firm, name: 'POP ANA ÎNTREPRINDERE FAMILIALĂ', legalForm: 'IF' }), false)
  delete process.env.PUBLIC_FIRMS_INDEX
})

test('faq answers only from shown facts', () => {
  const qa = pc.faq(firm)
  assert.ok(qa.some(([q, a]) => q.startsWith('Este') && a.startsWith('Da.')))
  assert.ok(qa.some(([, a]) => a.includes('pierdere netă de 50 lei')))
  const bare = pc.faq({ ...firm, financials: [], administrators: [], caen: null })
  assert.ok(!bare.some(([q]) => q.includes('cifră de afaceri') || q.includes('administrează')))
})

test('structured data carries Organization, BreadcrumbList and FAQPage', () => {
  const sd = pc.structuredData(firm)
  const types = sd['@graph'].map(n => n['@type'])
  assert.deepStrictEqual(types, ['Organization', 'BreadcrumbList', 'FAQPage'])
  assert.strictEqual(sd['@graph'][0].taxID, '1590082')
  assert.strictEqual(sd['@graph'][0].foundingDate, '1997-10-23')
})

// Report item B15: no administrator name in the FAQ or the FAQPage JSON-LD.
test('faq and JSON-LD carry the administrator count, never a name', () => {
  const many = { ...firm, administrators: [
    { name: 'POPESCU ION', role: 'Administrator' },
    { name: 'IONESCU MARIA', role: 'Asociat' },
    { name: null, role: 'Administrator', hidden: true },
  ] }
  const json = JSON.stringify(pc.structuredData(many))
  const text = JSON.stringify(pc.faq(many))
  for (const out of [json, text]) {
    assert.ok(!/POPESCU|IONESCU|null|ascuns/.test(out), out)
  }
  const [, answer] = pc.faq(many).find(([q]) => q.startsWith('Cine administrează'))
  assert.match(answer, /figurează 3 persoane în conducere/)
  const [, one] = pc.faq(firm).find(([q]) => q.startsWith('Cine administrează'))
  assert.match(one, /figurează o persoană în conducere/)
})

// Owner, 2026-11-12: a sole trader shows the county alone. In a village the
// locality beside the full name finds the home, so it stays off the visible
// line, the FAQ and the JSON-LD, with the street. Names are made up.
const pfa = {
  ...firm, cui: 38000001, name: 'EXEMPLU NEREAL PERSOANĂ FIZICĂ AUTORIZATĂ', legalForm: 'PFA', reg: 'F37/1/2017',
  county: 'Vaslui', locality: 'Sat Exemplu, Comuna Nereala', street: 'Str. Exemplu 1, Bl. A, Ap. 2', administrators: [],
}

test('sole traders are recognised by legal form, or by the name when the form is missing', () => {
  for (const legalForm of ['PFA', 'II', 'IF', 'PF', 'pfa']) assert.ok(pc.isSoleTrader({ ...pfa, legalForm }), legalForm)
  for (const name of ['POP ANA PERSOANA FIZICA AUTORIZATA', 'POP ANA ÎNTREPRINDERE INDIVIDUALĂ', 'POP ANA INTREPRINDERE FAMILIALA - RADIAT', 'POP ANA PFA', 'POP ANA I.I.']) {
    assert.ok(pc.isSoleTrader({ name, legalForm: null }), name)
  }
  assert.ok(!pc.isSoleTrader(firm))
  assert.ok(!pc.isSoleTrader({ name: 'WHAT IF SRL', legalForm: 'SRL' }))
  assert.ok(!pc.isSoleTrader({ name: 'IFTIMIE SRL', legalForm: null }))
})

test('a sole trader shows the county alone, a company keeps its full seat', () => {
  assert.strictEqual(pc.visibleAddress(pfa), 'Vaslui')
  const org = pc.structuredData(pfa)['@graph'][0]
  assert.deepStrictEqual(org.address, { '@type': 'PostalAddress', addressCountry: 'RO', addressRegion: 'Vaslui' })
  const all = JSON.stringify(pc.structuredData(pfa)) + JSON.stringify(pc.faq(pfa))
  assert.ok(!/Exemplu 1|Bl\. A|Ap\. 2|Sat Exemplu|Nereala/.test(all), all)
  assert.strictEqual(pc.faq(pfa).find(([q]) => q.startsWith('Unde')), undefined)
  assert.strictEqual(pc.visibleAddress({ ...pfa, county: null }), '')

  const [, where] = pc.faq(firm).find(([q]) => q.startsWith('Unde'))
  assert.match(where, /Str\. CORALILOR 22, Bucureşti Sectorul 1, Bucureşti/)
  assert.strictEqual(pc.structuredData(firm)['@graph'][0].address.streetAddress, 'Str. CORALILOR 22')
  assert.strictEqual(pc.structuredData(firm)['@graph'][0].address.addressLocality, 'Bucureşti Sectorul 1')
  assert.strictEqual(pc.visibleAddress(firm), 'Str. CORALILOR 22, Bucureşti Sectorul 1, Bucureşti')
})

// Owner, 2026-11-02: an objecting administrator arrives as
// { name: null, initials, hidden } and reads as the initials alone. An API
// answer from before the initials keeps the old label.
test('a hidden administrator reads as initials, with a unique key', () => {
  const rows = pc.adminRows({ administrators: [
    { name: 'POPESCU ION', role: 'Administrator' },
    { name: null, initials: 'M. D. E.', role: 'Administrator', hidden: true },
    { name: null, initials: 'M. D. E.', role: 'Administrator', hidden: true },
    { name: null, role: 'Asociat', hidden: true },
  ] })
  assert.deepStrictEqual(rows.map(r => [r.name, r.hidden, r.role]), [
    ['POPESCU ION', false, 'Administrator'],
    ['M. D. E.', true, 'Administrator'],
    ['M. D. E.', true, 'Administrator'],
    ['Administrator ascuns la cerere', true, 'Asociat'],
  ])
  assert.strictEqual(new Set(rows.map(r => r.key)).size, 4)
  assert.strictEqual(pc.HIDDEN_ADMIN, 'Administrator ascuns la cerere')
})

test('the data date is shown only when the API sends one', () => {
  assert.strictEqual(pc.dataAsOf(firm), null)
  assert.strictEqual(pc.dataAsOf({ ...firm, dataAsOf: '2026-10-19' }), '19.10.2026')
  assert.strictEqual(pc.dataAsOf({ ...firm, dataAsOf: 'soon' }), null)
})

// Owner, 2026-11-02: a full name is a Pro line. One render of /firma serves
// every viewer, so while the names-pro switch is on the page locks for all.
const named = { ...firm, administrators: [
  { name: 'POPESCU ION', role: 'Administrator', personKey: 'a1b2c3d4e5f60718' },
  { name: null, initials: 'M. D. E.', role: 'Asociat', hidden: true },
] }

test('the public record carries initials and a lock unless the names-pro switch is off', () => {
  for (const flags of [null, {}, { 'names-pro': true }]) {
    const out = pc.publicRecord(named, flags)
    assert.ok(!JSON.stringify(out).includes('POPESCU'), JSON.stringify(flags))
    assert.deepStrictEqual(out.administrators[0], { role: 'Administrator', personKey: 'a1b2c3d4e5f60718', name: null, initials: 'P. I.', locked: true })
    assert.deepStrictEqual(out.administrators[1], named.administrators[1])
    assert.strictEqual(out.name, 'OMV PETROM SA')
  }
  assert.strictEqual(pc.publicRecord(named, { 'names-pro': false }), named)
  assert.strictEqual(pc.publicRecord(null, {}), null)
  assert.ok(JSON.stringify(named).includes('POPESCU'), 'the API answer is not changed in place')
})

test('a locked administrator reads as initials with a lock, an objector as initials without one', () => {
  const rows = pc.adminRows(pc.publicRecord(named, {}))
  assert.deepStrictEqual(rows.map(r => [r.name, r.hidden, r.locked, r.role]), [
    ['P. I.', false, true, 'Administrator'],
    ['M. D. E.', true, false, 'Asociat'],
  ])
  assert.deepStrictEqual(pc.adminRows(named).map(r => [r.name, r.locked]), [['POPESCU ION', false], ['M. D. E.', false]])
})

test('nothing indexable on a locked page names the person', () => {
  const locked = pc.publicRecord(named, {})
  assert.ok(!JSON.stringify([pc.structuredData(locked), pc.faq(locked), pc.adminRows(locked)]).includes('POPESCU'))
})
