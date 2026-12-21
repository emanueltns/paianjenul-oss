// node --test tests/js
const test = require('node:test')
const assert = require('node:assert')
const nl = require('../../lib/server/name-lock')

test('initials take the first letter of each name word, diacritics kept', () => {
  assert.strictEqual(nl.initialsOf('MODEL DANA ELENA'), 'M. D. E.')
  assert.strictEqual(nl.initialsOf('ȘTEFĂNESCU-ȚEPEȘ ION'), 'Ș. Ț. I.')
  assert.strictEqual(nl.initialsOf('popescu  ion'), 'P. I.')
  assert.strictEqual(nl.initialsOf('A B C D E F'), 'A. B. C. D.')
  assert.strictEqual(nl.initialsOf(''), '')
  assert.strictEqual(nl.initialsOf(null), '')
})

test('a locked person keeps role and personKey, loses name and birth place', () => {
  const out = nl.lockPerson({ name: 'POPESCU ION', role: 'Administrator', personKey: 'abc', dated: true, birthPlace: 'Iași' })
  assert.deepStrictEqual(out, { role: 'Administrator', personKey: 'abc', dated: true, name: null, initials: 'P. I.', locked: true })
  assert.ok(!JSON.stringify(out).includes('POPESCU'))
})

test('a person who objected keeps the API initials, no lock, no key', () => {
  assert.deepStrictEqual(nl.lockPerson({ name: null, initials: 'M. D. E.', role: 'Administrator', hidden: true }),
    { name: null, initials: 'M. D. E.', role: 'Administrator', hidden: true })
  assert.deepStrictEqual(nl.lockPerson({ name: null, role: 'Administrator', hidden: true }),
    { name: null, role: 'Administrator', hidden: true })
  assert.deepStrictEqual(nl.lockPerson({ name: 'POPESCU ION', role: 'Asociat', hidden: true, personKey: 'k' }),
    { name: null, role: 'Asociat', hidden: true })
})

test('initials read any letter, the way the data API reads them', () => {
  assert.strictEqual(nl.initialsOf('ÉVA ÖRS-ŁUKASZ 3RD'), 'É. Ö. Ł. R.')
})

const firm = (cui, ...administrators) => ({ cui, name: `FIRMA ${cui}`, administrators })
const ION = { name: 'POPESCU ION', role: 'Administrator', personKey: 'k1', dated: true, birthPlace: 'Iași' }
const OBJECTOR = { name: null, initials: 'M. D. E.', role: 'Administrator', hidden: true }

test('a firm answer is locked person by person, the rest of it untouched', () => {
  const body = { success: true, data: firm(1, ION, OBJECTOR) }
  assert.ok(nl.carriesNames(body))
  const out = nl.lockAnswer(body)
  assert.deepStrictEqual(out, { success: true, data: firm(1, nl.lockPerson(ION), OBJECTOR) })
  assert.ok(!JSON.stringify(out).includes('POPESCU') && !JSON.stringify(out).includes('Iași'))
  assert.ok(!nl.carriesNames(out))
  assert.ok(JSON.stringify(body).includes('POPESCU'), 'the upstream answer is not changed in place')
})

test('a batch answer is locked in every firm it found', () => {
  const out = nl.lockAnswer({ success: true, data: { found: [firm(1, ION), firm(2), firm(3, { ...ION, name: 'IONESCU ANA' })] } })
  assert.deepStrictEqual(out.data.found.map(f => f.administrators.map(a => a.initials)), [['P. I.'], [], ['I. A.']])
  assert.ok(!/POPESCU|IONESCU/.test(JSON.stringify(out)))
})

test('answers that name nobody come back as they were', () => {
  for (const body of [{ success: true, data: firm(1, OBJECTOR) }, { success: true, data: firm(2) },
    { success: true, data: [{ cui: 1, name: 'FIRMA' }] }, { success: true, data: { found: [] } },
    { success: false, error: 'not found' }, { success: true, data: null }, null, undefined]) {
    assert.strictEqual(nl.carriesNames(body), false)
    assert.strictEqual(nl.lockAnswer(body), body)
  }
})

test('a locked person is found in a firm by key, never an objector or a stranger', () => {
  const f = firm(1, ION, OBJECTOR, { name: 'IONESCU ANA', role: 'Asociat', personKey: 'k2' })
  assert.strictEqual(nl.adminByKey(f, 'k1'), ION)
  assert.strictEqual(nl.adminByKey(f, 'k2').name, 'IONESCU ANA')
  assert.strictEqual(nl.adminByKey(f, 'k9'), null)
  assert.strictEqual(nl.adminByKey(firm(2, { ...ION, hidden: true }), 'k1'), null)
  assert.strictEqual(nl.adminByKey(firm(3, { ...ION, name: null }), 'k1'), null)
  assert.strictEqual(nl.adminByKey(null, 'k1'), null)
  assert.strictEqual(nl.adminByKey(firm(4), 'k1'), null)
})

test('person search records by key keep only that person, with no name or birth place', () => {
  const firms = [{ companyCui: '1', companyName: 'FIRMA 1', role: 'Administrator' }]
  const records = [
    { ...ION, companies: firms },
    { name: 'POPESCU ION', personKey: 'k7', dated: true, birthPlace: 'Cluj', companies: [{ companyCui: '9' }] },
    { name: null, initials: 'P. I.', hidden: true, personKey: 'k1' },
  ]
  const out = nl.keyRecords(records, 'k1')
  assert.deepStrictEqual(out, [{ role: 'Administrator', personKey: 'k1', dated: true, companies: firms, name: null, initials: 'P. I.', locked: true }])
  assert.ok(!/POPESCU|Iași|Cluj/.test(JSON.stringify(out)))
  for (const bad of [null, undefined, {}, 'x']) assert.deepStrictEqual(nl.keyRecords(bad, 'k1'), [])
})

test('the person-firms route takes a CUI and a 16-hex key, nothing else', () => {
  for (const ok of ['1', '12345678', '1234567890']) assert.ok(nl.CUI.test(ok), ok)
  for (const bad of ['', '12345678901', '1960101123456', 'RO123', '12 3', '-1']) assert.ok(!nl.CUI.test(bad), bad)
  assert.ok(nl.PERSON_KEY.test('a1b2c3d4e5f6a7b3'))
  for (const bad of ['', 'a1b2c3d4e5f6a7b', 'a1b2c3d4e5f6a7b34', 'A1B2C3D4E5F6A7B3', 'pfa-12345678', 'g1b2c3d4e5f6a7b3']) assert.ok(!nl.PERSON_KEY.test(bad), bad)
})
