// node --test tests/js/*.test.js
//
// The Pro satellite view's geocoder: which query a registry address becomes,
// that Nominatim is asked at most once a second and once per address, and
// that anything short of the registry's own building falls back to the town.
const test = require('node:test')
const assert = require('node:assert')

const geo = require('../../lib/server/geocode')

// The record the data API serves for 14399840, trimmed to what geocoding reads.
const DANTE = {
  cui: 14399840,
  address: 'Şos. VIRTUŢII 148, Bucureşti Sectorul 6, Bucureşti',
  locality: 'Bucureşti Sectorul 6',
  county: 'Bucureşti',
  lat: 44.43579,
  lng: 26.01649,
  geoPrecision: 'locality',
}
const firm = (street, locality, county) => ({ address: `${street}, ${locality}, ${county}`, locality, county, lat: 45, lng: 25, geoPrecision: 'locality' })

// Nominatim's answer for the query DANTE builds, as it came back on 2026-10-26.
const GRANT = {
  lat: '44.4506103', lon: '26.0452447', category: 'shop', type: 'mall', place_rank: 30,
  address: { shop: 'Grant Shopping Center', house_number: '148', road: 'Șoseaua Virtuții', suburb: 'Crângași', district: 'Sector 6', city: 'București', postcode: '060787', country: 'România', country_code: 'ro' },
}
const inSector = (n) => ({ ...GRANT, address: { ...GRANT.address, district: `Sector ${n}` } })

// A db whose `geocodes` collection is an array, with the calls it saw.
function fakeDb(rows = []) {
  const coll = {
    rows,
    findOne: async (q) => rows.find(r => r.cui === q.cui && r.addressHash === q.addressHash) || null,
    updateOne: async (q, u) => { if (!rows.some(r => r.cui === q.cui && r.addressHash === q.addressHash)) rows.push({ ...u.$setOnInsert }) },
    createIndex: async () => 'cui_1_addressHash_1',
  }
  return { coll, collection: (name) => { assert.strictEqual(name, 'geocodes'); return coll } }
}

// A fetch that answers from a list and counts the requests.
function fakeNominatim(...answers) {
  const calls = []
  const impl = async (url, opts) => {
    calls.push({ url: new URL(url), headers: opts.headers })
    const next = answers.length > 1 ? answers.shift() : answers[0]
    if (next instanceof Error) throw next
    if (typeof next === 'number') return new Response('busy', { status: next })
    return Response.json(next)
  }
  return { impl, calls }
}

const quiet = { info() {}, warn() {} }
const open = async () => true

test('a Bucharest address carries its sector as the city, the municipality as the state', () => {
  const q = geo.buildQuery(geo.parseRegistryAddress(DANTE))
  assert.strictEqual(q.street, '148 Șoseaua Virtuții')
  assert.strictEqual(q.city, 'Sector 6')
  assert.strictEqual(q.state, 'București')
  assert.strictEqual(q.country, 'Romania')
  assert.strictEqual(q.county, undefined)
})

test('a Bucharest address with no sector is not looked up: its street name repeats across sectors', () => {
  assert.strictEqual(geo.parseRegistryAddress(firm('Str. GRIVITEI 4', 'Bucureşti', 'Bucureşti')), null)
})

test('elsewhere the query names the town and the county, with the registry abbreviations spelled out', () => {
  const q = geo.buildQuery(geo.parseRegistryAddress(firm('Str.  BUDAI DELEANU 55', 'Municipiul Cluj-Napoca', 'Cluj')))
  assert.deepStrictEqual([q.street, q.city, q.county, q.state], ['55 Strada Budai Deleanu', 'Cluj-Napoca', 'Cluj', undefined])
  assert.strictEqual(geo.parseRegistryAddress(firm('B-dul MIHAI VITEAZU 3', 'Oraş Otopeni', 'Ilfov')).street, '3 Bulevardul Mihai Viteazu')
  assert.strictEqual(geo.parseRegistryAddress(firm('G-RAL GHEORGHE MAGHERU 31', 'Bucureşti Sectorul 1', 'Bucureşti')).street, '31 General Gheorghe Magheru')
  const village = geo.parseRegistryAddress(firm('Aeroportului 111', 'Sat Şcheia, Comuna Şcheia', 'Suceava'))
  assert.deepStrictEqual([village.city, village.parent], ['Șcheia', 'Șcheia'])
  const town = geo.parseRegistryAddress(firm('NICOLAE BĂLCESCU 4', 'Loc. Odobeşti, Oraş Odobeşti', 'Vrancea'))
  assert.deepStrictEqual([town.city, town.parent], ['Odobești', 'Odobești'])
  assert.strictEqual(geo.parseRegistryAddress(firm('Str. MARE 2', 'Satulung', 'Maramureş')).city, 'Satulung', 'a prefix is a whole word')
  assert.strictEqual(geo.parseRegistryAddress(firm('SOLD. NICULAE SEBE 13', 'Bucureşti Sectorul 3', 'Bucureşti')).street, '13 Soldat Niculae Sebe')
  assert.strictEqual(geo.parseRegistryAddress(firm('SG. ALEXANDRU CUTIERU 25A', 'Bucureşti Sectorul 6', 'Bucureşti')).street, '25A Sergent Alexandru Cutieru')
})

test('no street or no house number means no request: the town is the best answer there is', () => {
  assert.strictEqual(geo.parseRegistryAddress(firm('257A', 'Sat Ocoale, Comuna Gârda de Sus', 'Alba')), null)
  assert.strictEqual(geo.parseRegistryAddress(firm('Str. EXERCITIU', 'Municipiul Piteşti', 'Argeş')), null)
  // Building details after a comma never stand in for the house number.
  assert.strictEqual(geo.parseRegistryAddress(firm('Str. B.P.HASDEU, nr.16, etajul I', 'Municipiul Cluj-Napoca', 'Cluj')), null)
  assert.strictEqual(geo.parseRegistryAddress({ ...DANTE, address: null }), null)
})

test('only the registry building is a match: house number, street and sector all agree', () => {
  const parsed = geo.parseRegistryAddress(DANTE)
  assert.strictEqual(geo.pickMatch([GRANT], parsed), GRANT)
  assert.strictEqual(geo.pickMatch([inSector(2)], parsed), null, 'the same street in another sector')
  assert.strictEqual(geo.pickMatch([{ ...GRANT, address: { ...GRANT.address, house_number: '14' } }], parsed), null)
  const roadOnly = { ...GRANT, address: { road: 'Șoseaua Virtuții', district: 'Sector 6', city: 'București' } }
  assert.strictEqual(geo.pickMatch([roadOnly], parsed), null, 'a road without the number is kilometres of street')
  assert.strictEqual(geo.pickMatch([{ ...GRANT, address: { ...GRANT.address, road: 'Strada Virgiliu' } }], parsed), null)
  const cluj = geo.parseRegistryAddress(firm('Str. BUDAI DELEANU 55', 'Municipiul Cluj-Napoca', 'Cluj'))
  const hit = { lat: '46.76', lon: '23.61', address: { house_number: '55', road: 'Strada Ion Budai Deleanu', city: 'Cluj-Napoca', county: 'Cluj' } }
  assert.strictEqual(geo.pickMatch([hit], cluj), hit, 'OSM spells the full name')
  assert.strictEqual(geo.pickMatch([{ ...hit, address: { ...hit.address, county: 'Mureș' } }], cluj), null)
})

test('request slots are at least the interval apart, reserved before the wait', async () => {
  let clock = 1_000_000
  const slept = []
  const wait = geo.createRateGate(1100, { now: () => clock, sleep: async (ms) => { slept.push(ms) }, maxWaitMs: 5000 })
  assert.deepStrictEqual(await Promise.all([wait(), wait(), wait()]), [true, true, true])
  assert.deepStrictEqual(slept, [1100, 2200])
  clock += 10_000
  assert.strictEqual(await wait(), true)
  assert.deepStrictEqual(slept, [1100, 2200], 'an idle gate does not wait')
})

test('a queue longer than the wait limit answers no instead of holding the card', async () => {
  const wait = geo.createRateGate(1100, { now: () => 0, sleep: async () => {}, maxWaitMs: 2500 })
  assert.deepStrictEqual(await Promise.all([wait(), wait(), wait(), wait()]), [true, true, true, false])
})

test('the shared gate spaces real requests a second apart', async () => {
  const wait = geo.createRateGate(geo.MIN_INTERVAL_MS)
  const t0 = Date.now()
  await wait()
  await wait()
  assert.ok(Date.now() - t0 >= 1000, `${Date.now() - t0} ms`)
})

test('a street answer is stored once and served from the cache after', async () => {
  const db = fakeDb()
  const nom = fakeNominatim([GRANT])
  const first = await geo.locateOffice({ cui: 14399840, company: DANTE, db, fetchImpl: nom.impl, gate: open, log: quiet })
  assert.deepStrictEqual(first, { lat: 44.4506103, lng: 26.0452447, precision: 'street', source: 'nominatim', cached: false })
  const again = await geo.locateOffice({ cui: 14399840, company: DANTE, db, fetchImpl: nom.impl, gate: open, log: quiet })
  assert.strictEqual(again.cached, true)
  assert.strictEqual(again.precision, 'street')
  assert.strictEqual(nom.calls.length, 1)
  const [row] = db.coll.rows
  assert.deepStrictEqual(Object.keys(row).sort(), ['addressHash', 'at', 'cui', 'lat', 'lon', 'precision', 'source'])
  assert.strictEqual(row.addressHash, geo.hashAddress(DANTE))
  assert.match(nom.calls[0].headers['User-Agent'], /paianjenul\.ro.*contact@paianjenul\.ro/)
  assert.strictEqual(nom.calls[0].url.searchParams.get('city'), 'Sector 6')
})

test('two visitors at once cost one request', async () => {
  const db = fakeDb()
  const nom = fakeNominatim([GRANT])
  const args = { cui: 14399840, company: DANTE, db, fetchImpl: nom.impl, gate: open, log: quiet }
  const [a, b] = await Promise.all([geo.locateOffice(args), geo.locateOffice(args)])
  assert.strictEqual(nom.calls.length, 1)
  assert.strictEqual(a.precision, 'street')
  assert.strictEqual(b.precision, 'street')
})

test('a moved office is looked up again: the cache is per address', async () => {
  const db = fakeDb()
  const nom = fakeNominatim([GRANT], [])
  await geo.locateOffice({ cui: 14399840, company: DANTE, db, fetchImpl: nom.impl, gate: open, log: quiet })
  const moved = { ...firm('Str. GARA HERĂSTRĂU 6', 'Bucureşti Sectorul 2', 'Bucureşti'), cui: 14399840 }
  await geo.locateOffice({ cui: 14399840, company: moved, db, fetchImpl: nom.impl, gate: open, log: quiet })
  assert.strictEqual(nom.calls.length, 2)
  assert.strictEqual(nom.calls[1].url.searchParams.get('city'), 'Sector 2')
})

test('an address Nominatim cannot place falls back to the town, and the miss is cached too', async () => {
  const db = fakeDb()
  const nom = fakeNominatim([inSector(2)])
  const out = await geo.locateOffice({ cui: 14399840, company: DANTE, db, fetchImpl: nom.impl, gate: open, log: quiet })
  assert.deepStrictEqual(out, { lat: DANTE.lat, lng: DANTE.lng, precision: 'locality', source: 'registry', cached: false })
  assert.strictEqual(db.coll.rows[0].precision, 'locality')
  assert.strictEqual(db.coll.rows[0].lat, null)
  const again = await geo.locateOffice({ cui: 14399840, company: DANTE, db, fetchImpl: nom.impl, gate: open, log: quiet })
  assert.deepStrictEqual(again, { lat: DANTE.lat, lng: DANTE.lng, precision: 'locality', source: 'registry', cached: true })
  assert.strictEqual(nom.calls.length, 1)
})

test('a Nominatim outage shows the town now and asks again next time', async () => {
  const db = fakeDb()
  const nom = fakeNominatim(503, [GRANT])
  const down = await geo.locateOffice({ cui: 14399840, company: DANTE, db, fetchImpl: nom.impl, gate: open, log: quiet })
  assert.strictEqual(down.precision, 'locality')
  assert.strictEqual(db.coll.rows.length, 0)
  const up = await geo.locateOffice({ cui: 14399840, company: DANTE, db, fetchImpl: nom.impl, gate: open, log: quiet })
  assert.strictEqual(up.precision, 'street')
  assert.strictEqual(nom.calls.length, 2)
})

test('a full queue shows the town without a request', async () => {
  const db = fakeDb()
  const nom = fakeNominatim([GRANT])
  const out = await geo.locateOffice({ cui: 14399840, company: DANTE, db, fetchImpl: nom.impl, gate: async () => false, log: quiet })
  assert.strictEqual(out.precision, 'locality')
  assert.strictEqual(nom.calls.length, 0)
  assert.strictEqual(db.coll.rows.length, 0)
})

test('an address with nothing to look up never reaches Nominatim or the cache', async () => {
  const nom = fakeNominatim([GRANT])
  const db = { collection: () => { throw new Error('the cache must not be read') } }
  const county = { ...firm('257A', 'Sat Ocoale, Comuna Gârda de Sus', 'Alba'), geoPrecision: 'county' }
  const out = await geo.locateOffice({ cui: 1, company: county, db, fetchImpl: nom.impl, gate: open, log: quiet })
  assert.strictEqual(out.precision, 'county')
  assert.strictEqual(nom.calls.length, 0)
})
