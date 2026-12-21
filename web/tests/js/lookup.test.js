// node --test tests/js/*.test.js
//
// ONRC files ~122k sole traders (form PF) under their 13-digit CNP in place of
// a CUI. These tests pin the rule that no lookup answer, JSON or prose, ever
// carries one. Every id and name below is made up: a fixture must never be
// seeded from the register, or the test file becomes the leak it guards.
const crypto = require('crypto')
const test = require('node:test')
const assert = require('node:assert')

// 13 digits in CNP position order, but digits 4-5 are the birth month and 99
// is not a month, so this cannot be an issued CNP. Never put a real one here.
const CNP = '1999999999999'
const CUI = 14399840             // a real-shaped 10-digit company CUI

// Stub the upstream before lookup.js requires it. run() checks `instanceof
// UpstreamError`, so the stub has to export the real class, not a copy.
const upstreamPath = require.resolve('../../lib/server/upstream')
class UpstreamError extends Error {}
let routes = {}
const calls = []
let viesCalls = 0
let flagValues = { 'court-cases': true, 'public-contracts': true, 'anaf-status': true }
let flagsInit
require.cache[upstreamPath] = {
  id: upstreamPath,
  filename: upstreamPath,
  loaded: true,
  exports: {
    UpstreamError,
    ANAF_BASE: 'http://stub',
    anafAuthHeaders: () => ({}),
    viesCheck: async cui => { viesCalls += 1; return { cui, isValid: true, name: 'X', checkedAt: '2026-10-08' } },
    companyApi: async (p, init) => {
      if (p === 'flags') { flagsInit = init; return flagValues }
      calls.push(p)
      const hit = Object.keys(routes).find(k => p.startsWith(k))
      if (!hit) throw new Error(`unstubbed upstream path: ${p}`)
      return routes[hit]
    },
  },
}

const lookup = require('../../lib/server/lookup')

// Minimal Mongo stand-in: no quota ever blocks, nothing is persisted.
const db = {
  collection: () => ({
    createIndex: async () => {},
    findOne: async () => null,
    updateOne: async () => ({ modifiedCount: 1, upsertedCount: 0 }),
  }),
}
const user = { id: 'test-user', entitled: true }

const run = (name, args) => lookup.run(db, user, name, args)

// One PF row (id hidden) and one ordinary company row, in every shape the
// upstream hands back, so each tool sees both cases in one answer.
const pfRow = { name: 'EXEMPLU NEREAL PF', cui: Number(CNP), county: 'Vaslui', statusLabel: 'În funcțiune', locality: 'Vaslui' }
const okRow = { name: 'OMV PETROM SA', cui: CUI, county: 'Bucureşti', statusLabel: 'În funcțiune', locality: 'Bucureşti' }
const peopleGroups = [{
  name: 'ION POPESCU',
  birthPlace: 'Vaslui',
  companies: [
    { companyName: pfRow.name, companyCui: Number(CNP), role: 'Titular' },
    { companyName: okRow.name, companyCui: CUI, role: 'Administrator' },
  ],
}]

test.beforeEach(() => { routes = {}; calls.length = 0 })

test('maskCui drops a 13-digit id and keeps a real CUI untouched', () => {
  const hidden = lookup.maskCui({ name: 'A', cui: Number(CNP), county: 'Vaslui' })
  assert.strictEqual(hidden.cui, null)
  assert.strictEqual(hidden.cuiHidden, true)
  assert.strictEqual(hidden.county, 'Vaslui', 'every other public field survives')

  const plain = { name: 'B', cui: CUI }
  assert.strictEqual(lookup.maskCui(plain), plain, 'a real CUI row is returned as-is')

  // A turnover in lei reaches 11-13 digits, so masking must key off the field
  // name, never the shape of the value.
  const big = { name: 'C', cui: CUI, turnover: 1234567890123 }
  assert.strictEqual(lookup.maskCui(big).turnover, 1234567890123)
})

test('parseCui refuses a 13-digit id, so no CUI-keyed tool can be aimed at one', () => {
  assert.strictEqual(lookup.parseCui(CNP), null)
  assert.strictEqual(lookup.parseCui(`RO${CNP}`), null)
  assert.strictEqual(lookup.parseCui(String(CUI)), CUI)
})

// The DONE WHEN check: for every tool that can surface a PF row, the whole
// answer (data and text together) is searched for the raw id.
const surfaces = [
  ['search_companies', { query: 'madac' }, { 'search?q=': [pfRow, okRow] }],
  ['get_connections', { cui: String(CUI) }, {
    [`company/${CUI}`]: { name: okRow.name, cui: CUI, administrators: [{ name: 'ION POPESCU', role: 'Administrator' }] },
    'search/people?q=': peopleGroups,
  }],
  ['search_person', { name: 'Ion Popescu' }, { 'search/people?q=': peopleGroups }],
  ['get_person_portfolio', { name: 'Ion Popescu' }, {
    'person/portfolio?q=': [{
      name: 'ION POPESCU',
      totals: { companies: 2, withFigures: 1, turnover: 10, netResult: 1, employees: 3 },
      companies: [
        { name: pfRow.name, cui: Number(CNP), role: 'Titular', statusLabel: 'În funcțiune', figures: null },
        { name: okRow.name, cui: CUI, role: 'Administrator', statusLabel: 'În funcțiune', figures: { year: 2025, turnover: 10, netResult: 1, employees: 3 } },
      ],
    }],
  }],
  ['list_companies', { caen: '9602', county: 'Vaslui' }, {
    'companies/list?': { rows: [pfRow, okRow], total: 2, county: 'Vaslui', hasMore: false },
  }],
  ['advanced_search', { county: 'Vaslui' }, {
    'search/advanced?': { rows: [pfRow, okRow], year: 2025, hasMore: false },
  }],
]

for (const [tool, args, stub] of surfaces) {
  test(`${tool} never emits the raw 13-digit id`, async () => {
    routes = stub
    const out = await run(tool, args)
    assert.ok(out.ok, `${tool} failed: ${out.text}`)

    const whole = JSON.stringify(out)
    assert.ok(!whole.includes(CNP), `${tool} leaked the 13-digit id in its answer`)
    assert.ok(out.text.includes(lookup.CUI_HIDDEN), `${tool} should say '${lookup.CUI_HIDDEN}' for the PF row`)

    // Masking must not swallow the ordinary company alongside it.
    assert.ok(whole.includes(String(CUI)), `${tool} dropped the real CUI too`)
    assert.ok(out.text.includes(okRow.name), `${tool} dropped the real company's name`)
    // The PF stays visible as a firm; only its id goes.
    assert.ok(whole.includes(pfRow.name), `${tool} should still show the sole trader's name`)
  })
}

test('search_companies refuses a 13-digit query instead of resolving it to a name', async () => {
  routes = { 'search?q=': [pfRow] }   // upstream would answer; we must not ask
  for (const query of [CNP, `RO${CNP}`, ` ${CNP} `, '12345678901234']) {
    const out = await run('search_companies', { query })
    assert.strictEqual(out.ok, false, `query ${query.length} chars should be refused`)
    assert.strictEqual(out.code, 'bad_input')
  }
  assert.deepStrictEqual(calls, [], 'the id is never forwarded upstream')
})

test('search_companies still accepts a real CUI and a name', async () => {
  routes = { 'search?q=': [okRow] }
  const byCui = await run('search_companies', { query: String(CUI) })
  assert.ok(byCui.ok, byCui.text)
  assert.ok(calls[0].includes(String(CUI)))

  const byName = await run('search_companies', { query: 'omv petrom' })
  assert.ok(byName.ok, byName.text)
})

test('get_connections still excludes the queried firm from its own list', async () => {
  routes = {
    [`company/${CUI}`]: { name: okRow.name, cui: CUI, administrators: [{ name: 'ION POPESCU', role: 'Administrator' }] },
    'search/people?q=': peopleGroups,
  }
  const out = await run('get_connections', { cui: String(CUI) })
  assert.ok(out.ok)
  const others = out.data.people[0].otherCompanies
  assert.strictEqual(others.length, 1, 'only the PF remains after the self-filter')
  assert.strictEqual(others[0].name, pfRow.name)
  assert.strictEqual(others[0].cui, null)
  assert.strictEqual(others[0].cuiHidden, true)
})

test('get_connections never searches the register placeholder as a person', async () => {
  routes = {
    [`company/${CUI}`]: { name: okRow.name, cui: CUI, administrators: [
      { name: 'ION POPESCU', role: 'Administrator' },
      { name: 'FARA REPREZENTANT', role: 'Reprezentant al persoanei juridice' },
    ] },
    'search/people?q=': peopleGroups,
  }
  const out = await run('get_connections', { cui: String(CUI) })
  assert.ok(out.ok, out.text)
  assert.deepStrictEqual(out.data.people.map(p => p.name), ['ION POPESCU'])
  assert.ok(!calls.some(c => c.includes('FARA')), 'the placeholder is never sent upstream')
})

test('get_connections with skipProxies leaves out liquidators and proxy-only firms', async () => {
  const liquidated = { companyName: 'FIRMA LICHIDATA SRL', companyCui: 12345678, role: 'Lichidator judiciar' }
  routes = {
    [`company/${CUI}`]: { name: okRow.name, cui: CUI, administrators: [
      { name: 'ION POPESCU', role: 'Administrator' },
      { name: 'EXEMPLU INSOLV IPURL', role: 'Lichidator judiciar' },
    ] },
    'search/people?q=': [{ ...peopleGroups[0], companies: [...peopleGroups[0].companies, liquidated] }],
  }
  const all = await run('get_connections', { cui: String(CUI) })
  assert.ok(all.ok, all.text)
  assert.strictEqual(all.data.people.length, 2, 'off by default: both people listed')
  assert.ok(all.text.includes('FIRMA LICHIDATA SRL'))

  calls.length = 0
  const out = await run('get_connections', { cui: String(CUI), skipProxies: true })
  assert.ok(out.ok, out.text)
  assert.deepStrictEqual(out.data.people.map(p => p.name), ['ION POPESCU'])
  assert.deepStrictEqual(out.data.people[0].otherCompanies.map(c => c.name), [pfRow.name])
  assert.ok(!calls.some(c => c.includes('INSOLV')), 'the liquidator is never searched')
})

test('a tool answering about one ordinary company is byte-identical to before', async () => {
  routes = { [`company/${CUI}`]: { name: okRow.name, cui: CUI, reg: 'J1997008302407', administrators: [] } }
  const out = await run('get_company', { cui: String(CUI) })
  assert.ok(out.ok)
  assert.strictEqual(out.data.cui, CUI)
  assert.ok(!('cuiHidden' in out.data), 'no marker is added to a normal company')
  assert.ok(out.text.includes(`CUI ${CUI}`))
})

// ANAF's register (the data server's /company/<cui>/fiscal) rides on
// get_company and check_vat. Inactive is the warning, so it leads the line.
const inactiveFiscal = {
  found: true, vatRegistered: false, vatSince: '1994-11-01', vatUntil: '2025-07-31',
  vatOnCollection: false, splitVat: false, inactive: true, inactiveSince: '2026-03-17',
  reactivatedOn: null, eFactura: false, eFacturaSince: null, checkedAt: '2026-10-25', source: 'ANAF',
}

test('get_company says when ANAF declared the firm fiscally inactive', async () => {
  routes = { [`company/${CUI}`]: { name: okRow.name, cui: CUI, reg: 'J1997008302407', administrators: [], fiscal: inactiveFiscal } }
  const out = await run('get_company', { cui: String(CUI) })
  assert.ok(out.ok)
  assert.match(out.text, /INACTIVĂ FISCAL din 17\.03\.2026/)
  assert.match(out.text, /nu mai e plătitoare de TVA \(anulat la 31\.07\.2025\)/)
})

// registers.py: family-enterprise members ride in administrators, and the
// branches a firm opened in other EU states in euBranches.
test('get_company names family-enterprise members and EU branches', async () => {
  routes = { [`company/${CUI}`]: { name: okRow.name, cui: CUI, reg: 'F1997008302407', legalForm: 'IF',
    administrators: [{ name: 'POP ANA', role: 'Membru întreprindere familială' }],
    euBranches: [{ country: 'Italia', euid: 'ITRI.123' }, { country: 'Belgia', euid: null }] } }
  const out = await run('get_company', { cui: String(CUI) })
  assert.ok(out.ok)
  assert.match(out.text, /POP ANA \(Membru întreprindere familială\)/)
  assert.match(out.text, /Sucursale în alte state UE: Italia \(EUID ITRI\.123\); Belgia/)
})

test('check_vat answers from ANAF and VIES together', async () => {
  routes = { [`company/${CUI}/fiscal`]: inactiveFiscal }
  const out = await run('check_vat', { cui: String(CUI) })
  assert.ok(out.ok)
  assert.strictEqual(out.data.anaf.inactive, true)
  assert.strictEqual(out.data.isValid, true)
  assert.match(out.text, /^ANAF \(verificat 25\.10\.2026\): INACTIVĂ FISCAL/)
  assert.match(out.text, /VIES/)
})

test('check_vat still answers from VIES when ANAF is down', async () => {
  routes = {}
  const out = await run('check_vat', { cui: String(CUI) })
  assert.ok(out.ok)
  assert.strictEqual(out.data.anaf, null)
  assert.match(out.text, /ANAF: starea fiscală nu a putut fi verificată acum/)
})

test('get_court_cases lists cases and says when the portal is still reading', async () => {
  routes = { [`company/${CUI}/courts`]: {
    status: 'ok', name: okRow.name, total: 2, upcoming: 1, asPlaintiff: 1, asDefendant: 1, checkedAt: '2026-10-25',
    cases: [{ number: '1/2/2026', court: 'Tribunalul Hunedoara', object: 'faliment', role: 'Creditor', side: 'by',
      nextHearing: '2026-10-27', lastRuling: null }],
  } }
  const out = await run('get_court_cases', { cui: String(CUI) })
  assert.ok(out.ok)
  assert.match(out.text, /2 dosare pe portal\.just\.ro/)
  assert.match(out.text, /1\. dosarul 1\/2\/2026, Tribunalul Hunedoara, faliment, rol Creditor, termen următor 27\.10\.2026/)
  assert.match(out.text, /, 1 cu termen viitor\. Reclamantă sau creditoare în 1; pârâtă, debitoare sau intimată în 1\./)
  routes = { [`company/${CUI}/courts`]: {
    status: 'ok', name: okRow.name, total: 1, upcoming: 0, asPlaintiff: 0, asDefendant: 1, checkedAt: '2026-10-25',
    cases: [{ number: '16037/300/2024', court: 'Judecătoria Sectorul 2 Bucuresti', role: 'Pârât', side: 'against', nextHearing: null, lastRuling: null }],
  } }
  const one = await run('get_court_cases', { cui: String(CUI) })
  assert.match(one.text, /1 dosar pe portal\.just\.ro în care firma e parte\. Pârâtă, debitoare sau intimată în 1\./)
  assert.doesNotMatch(one.text, /în 0|0 cu termen/)
  routes = { [`company/${CUI}/courts`]: { status: 'pending', name: okRow.name, total: 0, cases: [] } }
  const wait = await run('get_court_cases', { cui: String(CUI) })
  assert.ok(wait.ok)
  assert.match(wait.text, /Întreabă din nou peste un minut/)
  routes = { [`company/${CUI}/courts`]: { status: 'error', name: okRow.name, total: 0, cases: [] } }
  const down = await run('get_court_cases', { cui: String(CUI) })
  assert.strictEqual(down.ok, false)
})

test('get_risk_analysis gives the level, the reasons and a pending court check', async () => {
  const check = (label, state, value) => ({ id: label, label, state, value, kind: 'signal', severity: 'medium', source: 'x' })
  routes = { [`company/${CUI}/risk`]: {
    version: 2, riskLevel: 'medium', year: 2024, hasData: true, pending: false,
    summary: '2 semnale.', peerNote: 'Comparat cu 900 firme cu diviziunea CAEN 55, pe bilanțurile din 2024.',
    checks: [check('Stare în registrul comerțului', 'ok', 'În funcțiune'),
      check('Pierdere între cele mai mari 5% din domeniu', 'flag', '12,2 mil. lei'),
      check('Procese cu termen viitor în care firma este pârâtă', 'info', 'Niciunul')],
  } }
  const out = await run('get_risk_analysis', { cui: `RO${CUI}` })
  assert.ok(out.ok)
  assert.match(out.text, new RegExp(`^CUI ${CUI}: Risc moderat, bilanțul pe 2024\\. 2 semnale\\.`))
  assert.match(out.text, /- Pierdere între cele mai mari 5% din domeniu: 12,2 mil\. lei/)
  assert.match(out.text, /- Procese cu termen viitor în care firma este pârâtă: Niciunul/)
  assert.doesNotMatch(out.text, /În funcțiune|întreabă din nou/)
  routes = { [`company/${CUI}/risk`]: {
    version: 2, riskLevel: 'partial', year: null, hasData: false, pending: true, summary: 'Nu am găsit semnale.', peerNote: null,
    checks: [check('Cerere de insolvență cu termen viitor, firma fiind debitoare', 'unknown', 'Se verifică la portal.just.ro')],
  } }
  const wait = await run('get_risk_analysis', { cui: String(CUI) })
  assert.match(wait.text, /^CUI \d+: Verificare incompletă\. Nu am găsit semnale\./)
  assert.match(wait.text, /- Cerere de insolvență .*: Se verifică la portal\.just\.ro\n.*întreabă din nou peste un minut/)
  assert.doesNotMatch(wait.text, /null/)
  routes = { [`company/${CUI}/risk`]: null }
  assert.strictEqual((await run('get_risk_analysis', { cui: String(CUI) })).code, 'not_found')
  flagValues = { ...flagValues, 'risk-v2': false }
  lookup.forgetFeatureFlags()
  try {
    assert.ok(!(await lookup.activeTools()).some(t => t.name === 'get_risk_analysis'))
    assert.strictEqual((await run('get_risk_analysis', { cui: String(CUI) })).code, 'disabled')
  } finally {
    flagValues = { ...flagValues, 'risk-v2': true }
    lookup.forgetFeatureFlags()
  }
})

test('get_public_contracts says what a consortium total means', async () => {
  routes = { [`company/${CUI}/contracts`]: {
    contracts: 3, value: 4500000, valueAlone: 500000, inConsortium: 1, authorities: 2,
    topAuthorities: [{ name: 'Comuna Barbuletu', cui: 4449402, contracts: 1, value: 4000000 }],
    latest: [{ date: '2025-12-29', authority: 'Comuna Barbuletu', object: 'Lucrari de constructii de drumuri', value: 4000000, partners: 1 }],
    coverage: { from: '2024Q1', to: '2026Q3', quarters: ['2024Q1', '2026Q3'] },
  } }
  const out = await run('get_public_contracts', { cui: String(CUI) })
  assert.ok(out.ok)
  assert.match(out.text, /3 contracte publice câștigate de la 2 autorități/)
  assert.match(out.text, /Unul a fost câștigat în asociere/)
  assert.match(out.text, /între T1 2024 și T3 2026/)
  assert.match(out.text, /1\. 29\.12\.2025, Comuna Barbuletu: Lucrari de constructii de drumuri/)
})

test('a switched-off feature leaves the tool list and refuses the call', async () => {
  flagValues = { 'court-cases': false, 'public-contracts': true, 'anaf-status': true }
  lookup.forgetFeatureFlags()
  const names = (await lookup.activeTools()).map(t => t.name)
  assert.ok(!names.includes('get_court_cases'))
  assert.ok(names.includes('get_public_contracts'))
  calls.length = 0
  const out = await run('get_court_cases', { cui: String(CUI) })
  assert.strictEqual(out.code, 'disabled')
  assert.deepStrictEqual(calls, [], 'a switched-off tool must not reach the data server')
  flagValues = { 'court-cases': true, 'public-contracts': true, 'anaf-status': true }
  lookup.forgetFeatureFlags()
  assert.ok((await lookup.activeTools()).some(t => t.name === 'get_court_cases'))
})

test('check_vat gives a free account ANAF alone and never asks VIES for it', async () => {
  routes = { [`company/${CUI}/fiscal`]: inactiveFiscal }
  viesCalls = 0
  const out = await lookup.run(db, { id: 'free-user', entitled: false }, 'check_vat', { cui: String(CUI) })
  assert.ok(out.ok)
  assert.strictEqual(out.data.anaf.inactive, true)
  assert.strictEqual(out.data.isValid, undefined)
  assert.match(out.text, /^ANAF/)
  assert.match(out.text, /VIES \(TVA intracomunitar\) face parte din planul Pro/)
  assert.strictEqual(viesCalls, 0)
})

test('check_vat refuses a free account while the ANAF switch is off', async () => {
  flagValues = { 'court-cases': true, 'public-contracts': true, 'anaf-status': false }
  lookup.forgetFeatureFlags()
  viesCalls = 0
  const out = await lookup.run(db, { id: 'free-user', entitled: false }, 'check_vat', { cui: String(CUI) })
  assert.strictEqual(out.code, 'pro_required')
  assert.strictEqual(viesCalls, 0)
  flagValues = { 'court-cases': true, 'public-contracts': true, 'anaf-status': true }
  lookup.forgetFeatureFlags()
})

test('check_vat leaves ANAF out while its switch is off', async () => {
  flagValues = { 'court-cases': true, 'public-contracts': true, 'anaf-status': false }
  lookup.forgetFeatureFlags()
  calls.length = 0
  routes = {}
  const out = await run('check_vat', { cui: String(CUI) })
  assert.ok(out.ok)
  assert.ok(!/ANAF/.test(out.text), out.text)
  assert.ok(/VIES/.test(out.text), out.text)
  assert.ok(!calls.some(p => p.endsWith('/fiscal')))
  flagValues = { 'court-cases': true, 'public-contracts': true, 'anaf-status': true }
  lookup.forgetFeatureFlags()
})

test('search_ngos maps a spoken county, reads the latest filed year and links the list', async () => {
  routes = {
    'ngos/counties': [{ county: 'Braşov', count: 2 }, { county: 'Cluj', count: 1 }],
    'ngos/555': { years: [{ year: 2025, income: 2085963, expenses: 1671820, surplus: 414143, deficit: 0, staff: 2 }] },
    'ngos?': {
      total: 2,
      items: [
        { cui: 555, name: 'ASOCIATIA EXEMPLU', kind: 'asociație', county: 'Braşov', locality: 'Braşov', income: 2085963, year: 2025, purpose: 'sprijin social' },
        { cui: null, name: 'FUNDATIA FARA CIF', kind: 'fundație', county: 'Braşov', state: 'dizolvată', income: null },
      ],
    },
  }
  calls.length = 0
  const out = await run('search_ngos', { county: 'brasov' })
  assert.ok(out.ok, out.text)
  assert.ok(calls.some(p => p.startsWith('ngos?') && p.includes('county=Bra%C5%9Fov')), calls.join(' '))
  assert.match(out.text, /2025: venituri 2\.085\.963 lei, cheltuieli 1\.671\.820 lei, excedent 414\.143 lei, angajați 2/)
  assert.match(out.text, /FUNDATIA FARA CIF · fără CUI în datele ANAF/)
  assert.match(out.text, /Stare în registru: dizolvată/)
  assert.match(out.text, /\/ong\?judet=Bra%C5%9Fov/)
  assert.strictEqual((await run('search_ngos', { county: 'Atlantida' })).code, 'bad_input')
  assert.strictEqual((await run('search_ngos', { query: CNP })).code, 'bad_input')
})

test('search_ngos leaves the list and refuses the call while its switch is off', async () => {
  flagValues = { 'court-cases': true, 'public-contracts': true, 'anaf-status': true, ngos: false }
  lookup.forgetFeatureFlags()
  assert.ok(!(await lookup.activeTools()).some(t => t.name === 'search_ngos'))
  calls.length = 0
  assert.strictEqual((await run('search_ngos', { query: 'crucea rosie' })).code, 'disabled')
  assert.deepStrictEqual(calls, [])
  flagValues = { 'court-cases': true, 'public-contracts': true, 'anaf-status': true }
  lookup.forgetFeatureFlags()
  assert.ok((await lookup.activeTools()).some(t => t.name === 'search_ngos'))
})

// Birth locality only separates namesakes (privacy notice, 7b). The data
// server lists one person once per role, so a repeated name with the same
// personKey is one person and shows no birth locality.
test('get_company keeps birthPlace only on administrators who share a name with someone else', async () => {
  const admins = [
    { name: 'ION POPESCU', role: 'Administrator', personKey: 'k1', dated: true, birthPlace: 'Vaslui' },
    { name: 'ION POPESCU', role: 'Asociat', personKey: 'k1', dated: true, birthPlace: 'Vaslui' },
    { name: 'MARIA POP', role: 'Administrator', personKey: 'k2', dated: true, birthPlace: 'Cluj' },
  ]
  routes = { [`company/${CUI}`]: { name: okRow.name, cui: CUI, administrators: admins } }
  const one = await run('get_company', { cui: String(CUI) })
  assert.ok(one.ok, one.text)
  assert.ok(one.data.administrators.every(a => !('birthPlace' in a)), JSON.stringify(one.data.administrators))
  assert.strictEqual(one.data.administrators.length, 3, 'no administrator is dropped')
  assert.ok(!/Vaslui|Cluj/.test(one.text), one.text)

  routes = { [`company/${CUI}`]: { name: okRow.name, cui: CUI, administrators: [
    ...admins, { name: 'Popescu Ion', role: 'Administrator', personKey: 'k3', dated: true, birthPlace: 'Iași' },
  ] } }
  const two = await run('get_company', { cui: String(CUI) })
  const places = two.data.administrators.map(a => a.birthPlace)
  assert.deepStrictEqual(places, ['Vaslui', 'Vaslui', undefined, 'Iași'])
  assert.match(two.text, /ION POPESCU, născut\(ă\) în Vaslui \(Administrator\)/)
  assert.match(two.text, /MARIA POP \(Administrator\)/)
})

test('search_person and get_person_portfolio show birthPlace only among same-name candidates', async () => {
  const group = (name, personKey, birthPlace) => ({ name, personKey, birthPlace, companies: [{ companyName: okRow.name, companyCui: CUI, role: 'Administrator' }] })
  routes = { 'search/people?q=': [group('ION POPESCU', 'k1', 'Vaslui'), group('ION POPESCU VASILE', 'k2', 'Cluj')] }
  const fuzzy = await run('search_person', { name: 'Ion Popescu' })
  assert.ok(fuzzy.ok, fuzzy.text)
  assert.ok(fuzzy.data.people.every(p => !('birthPlace' in p)))
  assert.ok(!/Vaslui|Cluj/.test(fuzzy.text), fuzzy.text)

  routes = { 'search/people?q=': [group('ION POPESCU', 'k1', 'Vaslui'), group('ION POPESCU', 'k3', 'Iași')] }
  const same = await run('search_person', { name: 'Ion Popescu' })
  assert.deepStrictEqual(same.data.people.map(p => p.birthPlace), ['Vaslui', 'Iași'])
  assert.match(same.text, /născut\(ă\) în Iași/)

  const totals = { companies: 1, withFigures: 0, turnover: 0, netResult: 0, employees: 0 }
  routes = { 'person/portfolio?q=': [{ ...group('ION POPESCU', 'k1', 'Vaslui'), totals, companies: [] }] }
  const port = await run('get_person_portfolio', { name: 'Ion Popescu' })
  assert.ok(port.ok, port.text)
  assert.ok(!('birthPlace' in port.data.people[0]))
  assert.ok(!/Vaslui/.test(port.text))
})

test('get_company and search_person carry the CC BY attribution line', async () => {
  const line = 'Sursa: Oficiul Național al Registrului Comerțului (data.gov.ro, licență CC BY 4.0) și Ministerul Finanțelor (situații financiare, CC BY 4.0); date prelucrate de paianjenul.ro. Despre persoanele afișate: https://www.paianjenul.ro/date-publice'
  routes = { [`company/${CUI}`]: { name: okRow.name, cui: CUI, administrators: [] } }
  const company = await run('get_company', { cui: String(CUI) })
  assert.ok(company.text.includes(`${line} Fișa completă: https://www.paianjenul.ro/investigate?cui=${CUI}`), company.text)
  routes = { 'search/people?q=': peopleGroups }
  const person = await run('search_person', { name: 'Ion Popescu' })
  assert.ok(person.text.endsWith(line), person.text)
})

test('check_sanctions labels every hit as an unverified name match', async () => {
  const hit = { name: 'VLADIMIR PUTIN', list: 'EU', program: 'UKR', ref: 'EU.1', kind: 'person' }
  routes = {
    [`company/${CUI}`]: { name: okRow.name, cui: CUI, administrators: [{ name: 'VLADIMIR PUTIN', role: 'Administrator' }] },
    'sanctions/search?q=OMV': { matches: [], builtAt: '2026-10-25' },
    'sanctions/search?q=VLADIMIR': { matches: [hit], builtAt: '2026-10-25' },
    'sanctions/search?q=Vladimir': { matches: [hit], builtAt: '2026-10-25' },
  }
  const byCui = await run('check_sanctions', { cui: String(CUI) })
  assert.ok(byCui.ok, byCui.text)
  assert.match(byCui.text, /VLADIMIR PUTIN: potrivire după nume, neverificată; confirmați pe lista oficială\. Pe listă: VLADIMIR PUTIN \(EU, UKR, ref EU\.1\)/)
  assert.ok(!/POSIBIL/.test(byCui.text))
  assert.deepStrictEqual(byCui.data.screened[1].matches[0], { ...hit, match: 'name', verified: false })

  const byName = await run('check_sanctions', { name: 'Vladimir Putin' })
  assert.ok(byName.ok, byName.text)
  assert.match(byName.text, /^„Vladimir Putin”: potrivire după nume, neverificată; confirmați pe lista oficială\. Pe listă:/)
  assert.strictEqual(byName.data.matches[0].verified, false)
})

// pj-suppress: the card route may still carry an objecting administrator's
// name with hidden: true; no tool answer or upstream query may.
test('an administrator hidden on request never reaches a tool answer or an upstream query', async () => {
  routes = {
    [`company/${CUI}`]: { name: okRow.name, cui: CUI, administrators: [
      { name: 'ANA ASCUNSA', initials: 'A. A.', role: 'Administrator', hidden: true },
      { name: 'ION POPESCU', role: 'Administrator' },
    ] },
    'search/people?q=': peopleGroups,
    'sanctions/search?q=': { matches: [], builtAt: '2026-10-25' },
  }
  calls.length = 0
  for (const tool of ['get_company', 'get_connections', 'check_sanctions']) {
    const out = await run(tool, { cui: String(CUI) })
    assert.ok(out.ok, out.text)
    assert.ok(!/ASCUNSA/i.test(out.text + JSON.stringify(out.data)), `${tool}: ${out.text}`)
  }
  assert.ok(!calls.some(p => /ASCUNSA/i.test(decodeURIComponent(p))), calls.join('\n'))
  const card = await run('get_company', { cui: String(CUI) })
  assert.match(card.text, /A\. A\. \(Administrator\)/)
})

// names-pro (owner, 2026-11-02): an account without Pro reads every person as
// initials, and person search is Pro. An objector keeps the initials alone.
const freeUser = { id: 'free-user', entitled: false }
const lockedCompany = {
  [`company/${CUI}`]: { name: okRow.name, cui: CUI, administrators: [
    { name: 'ION POPESCU', role: 'Administrator', personKey: 'abcdef0123456789' },
    { name: 'ANA ASCUNSA', initials: 'A. A.', role: 'Administrator', hidden: true },
  ] },
  'search/people?q=': peopleGroups,
  'sanctions/search?q=': { matches: [], builtAt: '2026-10-25' },
}

function withFlags(values, fn) {
  flagValues = values
  lookup.forgetFeatureFlags()
  return fn().finally(() => {
    flagValues = { 'court-cases': true, 'public-contracts': true, 'anaf-status': true }
    lookup.forgetFeatureFlags()
  })
}

for (const flags of [{ 'names-pro': true }, {}, null]) {
  test(`an account without Pro reads administrators as initials (switches ${JSON.stringify(flags)})`, () => withFlags(flags, async () => {
    routes = lockedCompany
    for (const tool of ['get_company', 'get_connections', 'check_sanctions']) {
      const out = await lookup.run(db, freeUser, tool, { cui: String(CUI) })
      assert.ok(out.ok, out.text)
      const all = out.text + JSON.stringify(out.data)
      assert.ok(!/POPESCU|ASCUNSA/i.test(all), `${tool}: ${all}`)
      assert.match(tool === 'check_sanctions' ? out.data.screened[1].name : out.text, /I\. P\./, tool)
      assert.match(out.text, /Numele complete ale persoanelor sunt incluse în Pro: https:\/\/www\.paianjenul\.ro\/pro/, tool)
    }
    const card = await lookup.run(db, freeUser, 'get_company', { cui: String(CUI) })
    assert.deepStrictEqual(card.data.administrators.map(a => [a.initials, !!a.locked, !!a.hidden]), [['I. P.', true, false], ['A. A.', false, true]])
    assert.strictEqual(card.data.administrators[0].personKey, 'abcdef0123456789', 'a free caller still follows the person by key')
  }))
}

test('a sanctions hit on a locked person names the list entry by initials too', () => withFlags({}, async () => {
  const hit = { name: 'VLADIMIR PUTIN', list: 'EU', program: 'UKR', ref: 'EU.1', kind: 'person' }
  routes = {
    [`company/${CUI}`]: { name: okRow.name, cui: CUI, administrators: [{ name: 'VLADIMIR PUTIN', role: 'Administrator' }] },
    'sanctions/search?q=OMV': { matches: [], builtAt: '2026-10-25' },
    'sanctions/search?q=VLADIMIR': { matches: [hit], builtAt: '2026-10-25' },
  }
  const out = await lookup.run(db, freeUser, 'check_sanctions', { cui: String(CUI) })
  assert.ok(out.ok, out.text)
  assert.ok(!/PUTIN/i.test(out.text + JSON.stringify(out.data)), out.text)
  assert.match(out.text, /V\. P\.: potrivire după nume, neverificată; confirmați pe lista oficială\. Pe listă: V\. P\. \(EU, UKR, ref EU\.1\)/)
  assert.strictEqual(out.data.screened[0].name, okRow.name, 'the firm keeps its name')
}))

test('person search is Pro while names-pro is on, and charges nothing', () => withFlags({}, async () => {
  routes = { 'search/people?q=': peopleGroups }
  calls.length = 0
  const store = recordingDb()
  const out = await lookup.run(store, freeUser, 'search_person', { name: 'Ion Popescu' })
  assert.strictEqual(out.code, 'pro_required')
  assert.match(out.text, /https:\/\/www\.paianjenul\.ro\/pro/)
  assert.deepStrictEqual(calls, [], 'a refused search must not reach the data server')
  assert.deepStrictEqual(store.writes, [], 'a refused search must not count toward the allowance')
  const listed = (await lookup.activeTools()).find(t => t.name === 'search_person')
  assert.strictEqual(listed.plan, 'pro')
  assert.match(listed.description, /^Pro plan only\. /)
  const pro = await lookup.run(db, user, 'search_person', { name: 'Ion Popescu' })
  assert.ok(pro.ok, pro.text)
  assert.strictEqual(pro.data.people[0].name, 'ION POPESCU')
}))

test('names-pro switched off gives every account the full names and person search again', () => withFlags({ 'names-pro': false }, async () => {
  routes = lockedCompany
  const card = await lookup.run(db, freeUser, 'get_company', { cui: String(CUI) })
  assert.match(card.text, /ION POPESCU \(Administrator\)/)
  assert.ok(!/ASCUNSA/i.test(card.text + JSON.stringify(card.data)), 'an objector stays hidden with the lock off')
  assert.ok(!/incluse în Pro/.test(card.text))
  const person = await lookup.run(db, freeUser, 'search_person', { name: 'Ion Popescu' })
  assert.ok(person.ok, person.text)
  const listed = (await lookup.activeTools()).find(t => t.name === 'search_person')
  assert.strictEqual(listed.plan, 'free')
  assert.ok(!/^Pro plan only/.test(listed.description))
}))

// A server page with `revalidate` keeps a plain fetch in the Next data cache
// for that long, so the switch read must opt out, or a switch turned off
// would not reach /firma (2026-11-03).
test('the feature switch read is never cached by Next', async () => {
  lookup.forgetFeatureFlags()
  flagsInit = undefined
  await lookup.featureFlags()
  assert.deepStrictEqual(flagsInit, { cache: 'no-store' })
})

// The quota store keys a searched name with an HMAC, never a plain hash: a
// plain hash of a guessed name would match it. Production with no key
// refuses the lookup instead of storing something weaker.
function recordingDb() {
  const writes = []
  return {
    writes,
    collection: () => ({
      createIndex: async () => {},
      findOne: async () => null,
      updateOne: async (filter, update) => { writes.push(update); return { modifiedCount: 1, upsertedCount: 0 } },
    }),
  }
}

function withEnv(vars, fn) {
  const saved = Object.fromEntries(Object.keys(vars).map(k => [k, process.env[k]]))
  const set = v => { for (const [k, x] of Object.entries(v)) { if (x === undefined) delete process.env[k]; else process.env[k] = x } }
  set(vars)
  return fn().finally(() => set(saved))
}

test('a searched name is stored as a keyed hash that depends on NAME_KEY_SECRET', () => withEnv({ NAME_KEY_SECRET: 'test-secret-one', NODE_ENV: 'production' }, async () => {
  routes = { 'search/people?q=': peopleGroups }
  const store = recordingDb()
  const out = await lookup.run(store, user, 'search_person', { name: 'Ion Popescu' })
  assert.ok(out.ok, out.text)
  const key = store.writes[0].$addToSet.cuis
  const plain = crypto.createHash('sha256').update('ion popescu').digest('hex').slice(0, 16)
  assert.match(key, /^p:[0-9a-f]{16}$/)
  assert.notStrictEqual(key, `p:${plain}`, 'the unsalted hash must not come back')
  assert.ok(!JSON.stringify(store.writes).toLowerCase().includes('popescu'))

  process.env.NAME_KEY_SECRET = 'test-secret-two'
  const other = recordingDb()
  await lookup.run(other, user, 'search_person', { name: 'Ion Popescu' })
  assert.notStrictEqual(other.writes[0].$addToSet.cuis, key)
}))

test('production without NAME_KEY_SECRET refuses name lookups and stores nothing', () => withEnv({ NAME_KEY_SECRET: undefined, NODE_ENV: 'production' }, async () => {
  routes = { 'search/people?q=': peopleGroups, 'person/portfolio?q=': [], 'sanctions/search?q=': { matches: [], builtAt: null } }
  for (const [tool, args] of [['search_person', { name: 'Ion Popescu' }], ['check_sanctions', { name: 'Ion Popescu' }], ['get_person_portfolio', { name: 'Ion Popescu' }]]) {
    const store = recordingDb()
    calls.length = 0
    const out = await lookup.run(store, user, tool, args)
    assert.strictEqual(out.code, 'unavailable', `${tool}: ${out.text}`)
    assert.deepStrictEqual(store.writes, [], `${tool} wrote to the quota store`)
    assert.deepStrictEqual(calls, [], `${tool} asked the data server`)
  }
}))

// Monthly row budget on the Pro list tools: the request asks the data server
// for no more than what is left, and an empty budget refuses before any call.
for (const [tool, args, path] of [
  ['list_companies', { caen: '9602', county: 'Vaslui', limit: 50 }, 'companies/list?'],
  ['advanced_search', { county: 'Vaslui', limit: 50 }, 'search/advanced?'],
]) {
  test(`${tool} takes its rows from the monthly budget`, async () => {
    const used = new Map()
    const budgetDb = {
      collection: name => ({
        createIndex: async () => {},
        findOne: async ({ _id }) => (name === 'row_usage' && used.has(_id) ? { count: used.get(_id) } : null),
        updateOne: async ({ _id }, u) => {
          if (name === 'row_usage') used.set(_id, (used.get(_id) || 0) + u.$inc.count)
          return { modifiedCount: 1, upsertedCount: 0 }
        },
      }),
    }
    const proUser = { id: 'budget-user', entitled: true }
    const month = require('../../lib/server/plan-limits').bucharestMonth()
    const budget = require('../../lib/server/plan-limits').PRO_MONTHLY_ROWS
    routes = { [path]: { rows: [okRow, okRow], total: 2, county: 'Vaslui', year: 2025, hasMore: false } }

    used.set(`budget-user:${month}`, budget - 10)
    let out = await lookup.run(budgetDb, proUser, tool, args)
    assert.ok(out.ok, out.text)
    assert.match(calls.at(-1), /limit=10(&|$)/, 'asks for only the 10 rows left')
    assert.strictEqual(used.get(`budget-user:${month}`), budget - 8, 'charges the rows it returned')

    used.set(`budget-user:${month}`, budget)
    calls.length = 0
    out = await lookup.run(budgetDb, proUser, tool, args)
    assert.strictEqual(out.ok, false)
    assert.match(out.text, /luna aceasta/)
    assert.strictEqual(calls.length, 0, 'an empty budget never reaches the data server')

    calls.length = 0
    out = await lookup.run(budgetDb, { ...proUser, legacyLimits: true }, tool, args)
    assert.ok(out.ok, 'a legacy subscriber is not budgeted')
    assert.match(calls.at(-1), /limit=50(&|$)/)
  })
}

// Owner, 2026-11-12: a sole trader's seat is the county alone, so companyApi
// hands the tools no locality and no coordinates (sole-trader-seat.js). The
// satellite tool then has nothing to show and says why.
test('the satellite view tells a sole trader apart from a firm with no locality', async () => {
  const seat = require('../../lib/server/sole-trader-seat')
  routes = { 'company/': seat.countyOnlyAnswer({
    cui: 38000001, name: 'POP ANA PERSOANĂ FIZICĂ AUTORIZATĂ', legalForm: 'PFA', statusLabel: 'În funcțiune',
    address: 'Sat Exemplu, Comuna Nereala, Neamţ', county: 'Neamţ', locality: 'Sat Exemplu, Comuna Nereala',
    lat: 46.94856, lng: 26.29598, geoPrecision: 'locality', administrators: [],
  }) }
  const view = await run('get_satellite_view', { cui: '38000001' })
  assert.strictEqual(view.ok, false)
  assert.match(view.text, /întreprindere individuală \(PFA, II, IF\).*doar județul/)

  const profile = await run('get_company', { cui: '38000001' })
  assert.match(profile.text, /Sediu: Neamţ(\n|$)/)
  assert.ok(!/Sat Exemplu|Nereala|46\.9/.test(profile.text + JSON.stringify(profile.data)), profile.text)

  routes = { 'company/': { cui: CUI, name: 'EXEMPLU TEST SRL', legalForm: 'SRL', county: 'Neamţ', lat: null, lng: null, geoPrecision: null } }
  const firm = await run('get_satellite_view', { cui: String(CUI) })
  assert.match(firm.text, /nu dă o localitate precisă/)
})
