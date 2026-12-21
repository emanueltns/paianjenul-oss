// node --test tests/js/*.test.js
//
// Owner, 2026-11-12: a sole trader (PFA, II, IF) shows the county alone. The
// fixtures use a village seat on purpose: that is the case where the locality
// beside the holder's name finds a home. Names, codes and places are made up.
const test = require('node:test')
const assert = require('node:assert')
const seat = require('../../lib/server/sole-trader-seat')
const { companyApi } = require('../../lib/server/upstream')

const VILLAGE = 'Sat Exemplu, Comuna Nereala'
const LEAK = /Sat Exemplu|Nereala|Str\. Livezii|46\.9|26\.2/

// The company answer of the data API, as get_company and the card read it.
const pfa = {
  cui: 38000001, name: 'POP ANA PERSOANĂ FIZICĂ AUTORIZATĂ', legalForm: 'PFA',
  address: `Str. Livezii 4, ${VILLAGE}, Neamţ`, county: 'Neamţ', locality: VILLAGE,
  lat: 46.94856, lng: 26.29598, geoPrecision: 'locality', administrators: [],
}
const srl = {
  cui: 12345678, name: 'EXEMPLU TEST SRL', legalForm: 'SRL',
  address: `Str. Livezii 4, ${VILLAGE}, Neamţ`, county: 'Neamţ', locality: VILLAGE,
  lat: 46.94856, lng: 26.29598, geoPrecision: 'locality',
}

test('a sole trader keeps the county and loses street, locality and coordinates', () => {
  const out = seat.countyOnlyAnswer(pfa)
  assert.deepStrictEqual(out, { ...pfa, address: 'Neamţ', locality: null, lat: null, lng: null, geoPrecision: null })
  assert.ok(!LEAK.test(JSON.stringify(out)))
  assert.strictEqual(pfa.locality, VILLAGE, 'the input is not changed')
})

test('a company comes back untouched, as the same object', () => {
  assert.strictEqual(seat.countyOnlyAnswer(srl), srl)
  const rows = [srl, { ...srl, cui: 2 }]
  assert.strictEqual(seat.countyOnlyAnswer(rows), rows)
  for (const v of [null, undefined, 'text', 7, []]) assert.strictEqual(seat.countyOnlyAnswer(v), v)
})

test('no key is added to a row that did not carry it', () => {
  const row = { name: 'POP ANA PFA', cui: 38000001, county: 'Neamţ', locality: VILLAGE, legalForm: 'PFA', statusLabel: 'În funcțiune' }
  assert.deepStrictEqual(seat.countyOnlyAnswer(row), { ...row, locality: null })
  assert.strictEqual(seat.countyOnlyAnswer({ ...pfa, county: null }).address, null)
})

test('every shape an answer takes is covered: rows, a batch, a listing, nested firms', () => {
  const row = { name: 'POP ANA ÎNTREPRINDERE INDIVIDUALĂ', cui: 38000002, county: 'Neamţ', locality: VILLAGE, legalForm: 'II' }
  const shapes = [
    [row, srl],
    { found: [pfa, srl], missing: [3] },
    { total: 2, county: 'Neamţ', rows: [row, srl], hasMore: false },
    { success: true, data: pfa },
    [{ name: 'POP ANA', personKey: '0123456789abcdef', firms: [pfa, srl] }],
    { ...srl, related: [{ ...pfa, legalForm: null }] },
  ]
  for (const shape of shapes) {
    const text = JSON.stringify(seat.countyOnlyAnswer(shape))
    const places = text.match(/Sat Exemplu/g) || []
    const kept = (JSON.stringify(shape).match(/EXEMPLU TEST SRL/g) || []).length * 2
    assert.strictEqual(places.length, kept, text)
  }
})

test('a name without a legal form is enough, a company with a look-alike name is not', () => {
  for (const name of ['POP ANA PFA', 'POP ANA I.I.', 'POP ANA INTREPRINDERE FAMILIALA - RADIAT']) {
    assert.strictEqual(seat.countyOnlyAnswer({ name, county: 'Neamţ', locality: VILLAGE }).locality, null, name)
  }
  for (const name of ['WHAT IF SRL', 'IFTIMIE SRL']) {
    assert.strictEqual(seat.countyOnlyAnswer({ name, legalForm: 'SRL', county: 'Neamţ', locality: VILLAGE }).locality, VILLAGE, name)
  }
})

test("a sole trader's history says nothing about the seat, a company's keeps it", () => {
  const months = [
    { month: '2026-11', compared: ['administrators', 'status', 'address'], changes: [
      { field: 'address', from: `${VILLAGE}, Neamţ`, to: 'Sat Altul, Comuna Nereala, Neamţ' },
      { field: 'status', from: 'În funcțiune', to: 'Dizolvare' },
    ] },
    { month: '2026-10', compared: [], changes: [] },
  ]
  const out = seat.countyOnlyAnswer({ cui: pfa.cui, name: pfa.name, reg: 'F27/1/2017', months })
  assert.deepStrictEqual(out.months[0].compared, ['administrators', 'status'])
  assert.deepStrictEqual(out.months[0].changes, [{ field: 'status', from: 'În funcțiune', to: 'Dizolvare' }])
  assert.ok(!/Sat /.test(JSON.stringify(out)))
  const firm = { cui: srl.cui, name: srl.name, months }
  assert.strictEqual(seat.countyOnlyAnswer(firm), firm)
})

// The one reader every server caller shares: the public page, the assistant
// tools, the satellite view, the export and the history route.
test('companyApi hands every caller the county alone for a sole trader', async t => {
  const answers = { 'company/38000001': pfa, 'company/12345678': srl }
  t.mock.method(global, 'fetch', async url => {
    const data = answers[String(url).split('/api/')[1]]
    return { status: 200, ok: true, json: async () => ({ success: true, data }) }
  })
  const got = await companyApi('company/38000001')
  assert.strictEqual(got.address, 'Neamţ')
  assert.ok(!LEAK.test(JSON.stringify(got)), JSON.stringify(got))
  assert.deepStrictEqual(await companyApi('company/12345678'), srl)
})

test('a company whose name ends like a sole trader form keeps its seat', () => {
  for (const name of ['CASA II', 'WHAT IF', 'STUDIO PFA']) {
    const firm = { ...srl, name, legalForm: 'SRL' }
    assert.strictEqual(seat.isSoleTrader(firm), false, name)
    assert.strictEqual(seat.countyOnlyAnswer(firm), firm, name)
  }
  // A row with no legal form has only the name to go by.
  assert.strictEqual(seat.isSoleTrader({ name: 'POP ANA II' }), true)
  assert.strictEqual(seat.isSoleTrader({ name: 'POP ANA', legalForm: 'AF' }), true)
  // The words written out win over a legal form that says otherwise.
  assert.strictEqual(seat.isSoleTrader({ name: 'POP ANA PERSOANĂ FIZICĂ AUTORIZATĂ', legalForm: 'SRL' }), true)
})

// VIES answers with the registered seat in full and with no legal form.
const { viesCheck } = require('../../lib/server/upstream')
const viesFetch = firms => async url => {
  const u = String(url)
  if (u.includes('ec.europa.eu')) {
    const cui = u.split('/vat/')[1]
    return { status: 200, ok: true, json: async () => ({
      userError: 'VALID', isValid: true, requestDate: '2026-11-12', ...firms[cui].vies,
    }) }
  }
  const firm = firms[u.split('/company/')[1]]?.record
  if (!firm) return { status: 404, ok: false, json: async () => ({ success: false }) }
  return { status: 200, ok: true, json: async () => ({ success: true, data: firm }) }
}

test('the VAT register address of a sole trader is not passed on', async t => {
  const full = `STR. LIVEZII 4, ${VILLAGE.toUpperCase()}, NEAMŢ`
  t.mock.method(global, 'fetch', viesFetch({
    // VIES often shortens the name, so the firm's own record has to decide.
    38000001: { vies: { name: 'POP ANA', address: full }, record: pfa },
    38000002: { vies: { name: 'POP ION PERSOANA FIZICA AUTORIZATA', address: full } },
    12345678: { vies: { name: 'EXEMPLU TEST SRL', address: full }, record: srl },
    12345679: { vies: { name: 'FIRMA NECUNOSCUTA SRL', address: full } },
  }))
  const shortName = await viesCheck('38000001')
  assert.deepStrictEqual([shortName.isValid, shortName.name, shortName.address], [true, 'POP ANA', null])
  assert.strictEqual((await viesCheck('38000002')).address, null)
  assert.strictEqual((await viesCheck('12345678')).address, full, 'a company keeps its VIES address')
  assert.strictEqual((await viesCheck('12345679')).address, null, 'a firm we cannot read keeps none')
})
