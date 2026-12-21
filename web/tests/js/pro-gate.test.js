// node --test tests/js/*.test.js
//
// The server gate every Pro route asks first. These pin who gets through, what
// a refused caller reads, and that a refused caller costs no upstream call.
const test = require('node:test')
const assert = require('node:assert')

const stub = (rel, exports) => {
  const path = require.resolve(rel)
  require.cache[path] = { id: path, filename: path, loaded: true, exports }
}

let flagValues = {}
let flagReads = 0
stub('../../lib/server/lookup', {
  featureFlags: async () => { flagReads += 1; return flagValues },
  switchedOff: (flags, name) => flags?.[name] === false,
})
stub('../../lib/server/mongo', { connectToMongo: async () => { throw new Error('the default db must not be reached') } })

const accounts = require('../../lib/server/accounts')
const { requirePro, seesNames, upstreamPath, proUpstream } = require('../../lib/server/pro-gate')
const { PEOPLE_SEARCH } = require('../../lib/server/name-lock')

const SECRET = 'test-session-secret'
const request = (headers = {}) => new Request('https://paianjenul.ro/api/report/14399840', { headers })
const signedIn = () => request({ cookie: `paianjen_session=${SECRET}` })

// A session row for SECRET pointing at one user with the given plan.
const dbWith = entitled => ({
  collection: name => ({
    findOne: async query => {
      if (name === 'sessions') return query.sessionHash === accounts.hash(SECRET) ? { userId: 'u1' } : null
      return query.id === 'u1' ? { id: 'u1', entitled } : null
    },
  }),
})
const neverDb = async () => { throw new Error('an anonymous caller must not reach Mongo') }

const gate = { flag: 'pdf-report', message: 'Raportul PDF este inclus în Pro.' }

test.beforeEach(() => { flagValues = {}; flagReads = 0; delete process.env.PRO_ACCESS_KEYS })

test('an anonymous caller gets 402 without Mongo or the feature switches', async () => {
  const res = await requirePro(request(), gate, neverDb)
  assert.strictEqual(res.status, 402)
  assert.strictEqual(res.headers.get('cache-control'), 'no-store')
  assert.deepStrictEqual(await res.json(), { success: false, error: gate.message, code: 'pro_required', pro: true })
  assert.strictEqual(flagReads, 0)
})

test('a signed-in free account gets 402', async () => {
  const res = await requirePro(signedIn(), gate, async () => dbWith(false))
  assert.strictEqual(res.status, 402)
})

test('a subscriber goes through', async () => {
  assert.strictEqual(await requirePro(signedIn(), gate, async () => dbWith(true)), null)
})

test('a comp key goes through without Mongo', async () => {
  process.env.PRO_ACCESS_KEYS = 'comp-1'
  assert.strictEqual(await requirePro(request({ 'x-pro-key': 'comp-1' }), gate, neverDb), null)
})

test('a switched-off feature answers 200 disabled, even to a subscriber', async () => {
  flagValues = { 'pdf-report': false }
  const res = await requirePro(signedIn(), gate, async () => dbWith(true))
  assert.strictEqual(res.status, 200)
  assert.deepStrictEqual(await res.json(), { success: false, disabled: true, error: 'pdf-report is switched off' })
})

test('unreadable switches leave a paid feature on', async () => {
  flagValues = null
  assert.strictEqual(await requirePro(signedIn(), gate, async () => dbWith(true)), null)
})

test('a Mongo outage answers 503, not a free pass and not a crash', async () => {
  const res = await requirePro(signedIn(), gate, async () => { throw new Error('ECONNREFUSED') })
  assert.strictEqual(res.status, 503)
  assert.strictEqual((await res.json()).success, false)
})

const BASE = 'http://127.0.0.1:8117/api'
const proxied = segments => proUpstream(upstreamPath(BASE, segments)) !== null

test('the proxy refuses the Pro data-API routes however the path is spelled', () => {
  for (const segments of [['person', 'portfolio'], ['companies', 'list'], ['company', '14399840', 'history'],
    ['company', 'RO14399840', 'history'], ['person/portfolio'], ['person', '.', 'portfolio'],
    ['x', '..', 'person', 'portfolio'], ['person', '', 'portfolio'], ['person\\portfolio'],
    ['person', 'portfolio?q=x'], ['..', '..', 'health']]) {
    assert.strictEqual(proxied(segments), true, segments.join('/'))
  }
})

test('the routes the site reads stay free', () => {
  for (const segments of [['search'], ['search', 'people'], ['persoane'], ['company', '14399840'],
    ['company', '14399840', 'financials'], ['company', '14399840', 'balance', '2024'],
    ['company', '14399840', 'courts'], ['company', '14399840', 'contracts'], ['company', '14399840', 'fiscal'],
    ['flags'], ['ngos'], ['ngos', 'counties'], ['stats', 'counties'], ['sanctions', 'search']]) {
    assert.strictEqual(proxied(segments), false, segments.join('/'))
  }
})

test('the proxied history follows its switch, the other Pro routes have none', async () => {
  assert.deepStrictEqual(proUpstream('company/14399840/history'), { flag: 'company-history' })
  assert.deepStrictEqual(proUpstream('person/portfolio'), { flag: undefined })
  flagValues = { 'company-history': false }
  const res = await requirePro(signedIn(), { ...proUpstream('company/14399840/history'), message: 'x' }, async () => dbWith(true))
  assert.strictEqual((await res.json()).disabled, true)
})

test('an encoded slash still reads as advanced search', () => {
  assert.strictEqual(upstreamPath(BASE, ['search/advanced']), 'search/advanced')
  assert.strictEqual(upstreamPath(BASE, ['search', '.', 'advanced']), 'search/advanced')
})

test('full names: only Pro sees them, and an unreadable plan sees initials', async () => {
  assert.strictEqual(await seesNames(request(), neverDb), false)
  assert.strictEqual(await seesNames(signedIn(), async () => dbWith(false)), false)
  assert.strictEqual(await seesNames(signedIn(), async () => dbWith(true)), true)
  process.env.PRO_ACCESS_KEYS = 'comp-1'
  assert.strictEqual(await seesNames(request({ 'x-pro-key': 'comp-1' }), neverDb), true)
  assert.strictEqual(await seesNames(signedIn(), async () => { throw new Error('ECONNREFUSED') }), false)
})

test('full names: the names-pro switch off shows them to everyone, an unreadable switch keeps the lock', async () => {
  flagValues = { 'names-pro': false }
  assert.strictEqual(await seesNames(request(), neverDb), true)
  flagValues = null
  assert.strictEqual(await seesNames(request(), neverDb), false)
})

test('person search reads as person search however the path is spelled', () => {
  for (const segments of [['search', 'people'], ['search/people'], ['search', '.', 'people'], ['search', '', 'people'],
    ['x', '..', 'search', 'people'], ['persoane'], ['search', 'people', '']]) {
    assert.ok(PEOPLE_SEARCH.test(upstreamPath(BASE, segments)), segments.join('/'))
  }
  for (const segments of [['search'], ['search', 'advanced'], ['company', '14399840'], ['search', 'peoplex']]) {
    assert.ok(!PEOPLE_SEARCH.test(upstreamPath(BASE, segments)), segments.join('/'))
  }
})
