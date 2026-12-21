// node --test tests/js/*.test.js
//
// The rate limiter reads the plan through accounts.proForRateLimit. These
// tests pin when it may touch Mongo: never for an anonymous caller or a comp
// key, once a minute for a signed-in one, and a failed lookup never sticks.
const test = require('node:test')
const assert = require('node:assert')
const accounts = require('../../lib/server/accounts')

const request = (headers) => ({ headers: new Headers(headers) })
const signedIn = (secret) => request({ cookie: `${accounts.SESSION_COOKIE}=${secret}` })

// Counts every database open and read, so a test can say "no round trip".
function fakeMongo({ entitled }) {
  const counts = { opens: 0, reads: 0 }
  const db = {
    collection: (name) => ({
      findOne: async () => {
        counts.reads += 1
        return name === 'sessions' ? { userId: 'u1' } : { id: 'u1', entitled }
      },
    }),
  }
  return { counts, getDb: async () => { counts.opens += 1; return db } }
}

test('an anonymous caller is Free without opening the database', async () => {
  const mongo = fakeMongo({ entitled: true })
  assert.strictEqual(await accounts.proForRateLimit(request({}), mongo.getDb), false)
  assert.strictEqual(mongo.counts.opens, 0)
})

test('a comp key is Pro without opening the database', async () => {
  process.env.PRO_ACCESS_KEYS = 'comp-key-1'
  const mongo = fakeMongo({ entitled: false })
  assert.strictEqual(await accounts.proForRateLimit(request({ 'x-pro-key': 'comp-key-1' }), mongo.getDb), true)
  assert.strictEqual(mongo.counts.opens, 0)
  delete process.env.PRO_ACCESS_KEYS
})

test('a subscriber is Pro, read from Mongo once a minute', async (t) => {
  let clock = 1_000_000
  t.mock.method(Date, 'now', () => clock)
  const mongo = fakeMongo({ entitled: true })
  assert.strictEqual(await accounts.proForRateLimit(signedIn('subscriber'), mongo.getDb), true)
  const reads = mongo.counts.reads
  clock += 59_000
  assert.strictEqual(await accounts.proForRateLimit(signedIn('subscriber'), mongo.getDb), true)
  assert.strictEqual(mongo.counts.reads, reads)
  clock += 2_000
  assert.strictEqual(await accounts.proForRateLimit(signedIn('subscriber'), mongo.getDb), true)
  assert.ok(mongo.counts.reads > reads)
})

test('a signed-in free account is remembered as Free too', async () => {
  const mongo = fakeMongo({ entitled: false })
  assert.strictEqual(await accounts.proForRateLimit(signedIn('free-account'), mongo.getDb), false)
  assert.strictEqual(await accounts.proForRateLimit(signedIn('free-account'), mongo.getDb), false)
  assert.strictEqual(mongo.counts.opens, 1)
})

test('a Mongo failure answers Free and is not remembered', async (t) => {
  t.mock.method(console, 'warn', () => {})
  const down = async () => { throw new Error('mongo down') }
  assert.strictEqual(await accounts.proForRateLimit(signedIn('during-outage'), down), false)
  const mongo = fakeMongo({ entitled: true })
  assert.strictEqual(await accounts.proForRateLimit(signedIn('during-outage'), mongo.getDb), true)
})
