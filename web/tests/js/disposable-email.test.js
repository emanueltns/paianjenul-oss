// node --test tests/js/*.test.js
//
// The throwaway-mailbox block. These pin which addresses it refuses, that an
// account which ever paid is never locked out, that the switch opens it again,
// and that an ordinary account costs neither a switch read nor a query.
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

const disposable = require('../../lib/server/disposable-email')
const accounts = require('../../lib/server/accounts')
const oauth = require('../../lib/server/oauth')
const DOMAINS = require('../../lib/server/disposable-email-domains.json')

const THROWAWAY = 'someone123@jobkeeping.com'
const ORDINARY = 'ana@gmail.com'

const reset = (values = {}) => { flagValues = values; flagReads = 0 }

// One users row, found by email or by id, with every read counted.
function dbWith(user, extra = {}) {
  const reads = []
  return {
    reads,
    collection: (name) => ({
      findOne: async (query) => {
        reads.push(name)
        if (name === 'users') return user && (query.email === user.email || query.id === user.id) ? user : null
        return extra[name] || null
      },
      updateOne: async () => ({}),
    }),
  }
}

test('a listed domain is a throwaway, in any letter case, on a subdomain or with a trailing dot', () => {
  for (const email of [THROWAWAY, 'X@JobKeeping.COM', 'x@mail.jobkeeping.com', 'x@jobkeeping.com.', ' x@mailinator.com ']) {
    assert.strictEqual(disposable.isDisposable(email), true, email)
  }
})

test('an ordinary mailbox, a mail alias service and a broken address are not throwaways', () => {
  for (const email of [ORDINARY, 'ion@yahoo.ro', 'ion@firma-mea.ro', 'ion@simplelogin.com', 'ion@privaterelay.appleid.com', 'jobkeeping.com', 'x@com', '', null, undefined]) {
    assert.strictEqual(disposable.isDisposable(email), false, String(email))
  }
})

// A refresh of the list must not start refusing the mailboxes real customers use.
test('the list holds bare lowercase domains and none of the common providers', () => {
  assert.ok(DOMAINS.length > 5000)
  assert.ok(DOMAINS.every(d => /^[a-z0-9.-]+\.[a-z0-9-]+$/.test(d)))
  const listed = new Set(DOMAINS)
  const real = ['gmail.com', 'googlemail.com', 'yahoo.com', 'yahoo.ro', 'ymail.com', 'outlook.com', 'hotmail.com', 'live.com', 'icloud.com', 'me.com', 'proton.me', 'protonmail.com', 'gmx.com', 'mail.com', 'aol.com', 'yandex.com', 'mail.ru', 'zoho.com', 'fastmail.com', 'rdslink.ro', 'clicknet.ro', 'simplelogin.com', 'addy.io', 'privaterelay.appleid.com', 'mozmail.com', 'duck.com']
  assert.deepStrictEqual(real.filter(d => listed.has(d)), [])
})

test('a free account on a throwaway mailbox is locked out while the switch is on or unreadable', async () => {
  reset({})
  assert.strictEqual(await disposable.locksOut({ email: THROWAWAY }), true)
  reset({ [disposable.FLAG]: true })
  assert.strictEqual(await disposable.locksOut({ email: THROWAWAY }), true)
  reset(null)
  assert.strictEqual(await disposable.locksOut({ email: THROWAWAY }), true)
})

test('the switch turned off lets a throwaway mailbox in again', async () => {
  reset({ [disposable.FLAG]: false })
  assert.strictEqual(await disposable.locksOut({ email: THROWAWAY }), false)
})

test('an account that ever paid is never locked out', async () => {
  reset({})
  assert.strictEqual(await disposable.locksOut({ email: THROWAWAY, entitled: true, subscriptionId: 'sub_1' }), false)
  assert.strictEqual(await disposable.locksOut({ email: THROWAWAY, entitled: false, subscriptionId: 'sub_1' }), false)
  // A checkout opened and left: a Stripe customer, no subscription.
  assert.strictEqual(await disposable.locksOut({ email: THROWAWAY, entitled: false, stripeCustomerId: 'cus_1' }), true)
})

test('an ordinary account reads no switch', async () => {
  reset({})
  assert.strictEqual(await disposable.locksOut({ email: ORDINARY }), false)
  assert.strictEqual(await disposable.locksOut(null), false)
  assert.strictEqual(flagReads, 0)
})

test('a new throwaway address is refused and an ordinary one costs no query', async () => {
  reset({})
  const empty = dbWith(null)
  assert.strictEqual(await disposable.refuses(empty, THROWAWAY), true)
  assert.strictEqual(await disposable.refuses(empty, ORDINARY), false)
  assert.deepStrictEqual(empty.reads, ['users'])
})

test('a throwaway address whose account ever paid is not refused', async () => {
  reset({})
  const payer = dbWith({ id: 'u1', email: THROWAWAY, entitled: true, subscriptionId: 'sub_1' })
  assert.strictEqual(await disposable.refuses(payer, THROWAWAY), false)
  const free = dbWith({ id: 'u1', email: THROWAWAY, entitled: false })
  assert.strictEqual(await disposable.refuses(free, THROWAWAY), true)
})

test('a session of a locked account reads as signed out, and as signed in with the switch off', async () => {
  const user = { id: 'u1', email: THROWAWAY, entitled: false }
  const db = dbWith(user, { sessions: { userId: 'u1' } })
  const request = { headers: new Headers({ cookie: `${accounts.SESSION_COOKIE}=secret` }) }
  reset({})
  assert.strictEqual(await accounts.currentUser(db, request), null)
  reset({ [disposable.FLAG]: false })
  assert.strictEqual(await accounts.currentUser(db, request), user)
})

test('a session of an ordinary account is untouched', async () => {
  reset({})
  const user = { id: 'u1', email: ORDINARY, entitled: false }
  const db = dbWith(user, { sessions: { userId: 'u1' } })
  const request = { headers: new Headers({ cookie: `${accounts.SESSION_COOKIE}=secret` }) }
  assert.strictEqual(await accounts.currentUser(db, request), user)
  assert.strictEqual(flagReads, 0)
})

test('an API key and an agent token of a locked account stop working', async () => {
  const user = { id: 'u1', email: THROWAWAY, entitled: false }
  const db = dbWith(user, { api_keys: { _id: 1, userId: 'u1' }, oauth_tokens: { userId: 'u1', grantId: 'g1' } })
  const withBearer = token => ({ headers: new Headers({ authorization: `Bearer ${token}` }) })
  const KEY = 'pj_0123456789abcdefghij'
  const TOKEN = 'agent-token-0123456789abcdef'
  reset({})
  assert.strictEqual(await oauth.authenticate(db, withBearer(KEY)), null)
  assert.strictEqual(await oauth.authenticate(db, withBearer(TOKEN)), null)
  // The same requests with the switch off prove the null above came from the
  // block and not from an unreadable token.
  reset({ [disposable.FLAG]: false })
  assert.strictEqual(await oauth.authenticate(db, withBearer(KEY)), user)
  assert.strictEqual(await oauth.authenticate(db, withBearer(TOKEN)), user)
})

test('RFC 2606/6761 reserved test domains and TLDs are refused everywhere throwaways are', async () => {
  const reserved = [
    'probe-crash@example.com',
    'x@sub.example.com',
    'oracle-probe-zz9@EXAMPLE.NET',
    'x@example.org.',
    'invalid-probe-test@example.invalid',
    'x@foo.test',
    'x@bar.example',
    'x@a.localhost',
  ]
  for (const email of reserved) {
    assert.strictEqual(disposable.isReservedTestDomain(email), true, email)
    assert.strictEqual(disposable.isDisposable(email), true, email)
    assert.strictEqual(disposable.refusalFor(email), disposable.RESERVED_REFUSAL, email)
  }
  assert.strictEqual(disposable.refusalFor(THROWAWAY), disposable.REFUSAL)

  reset({})
  const empty = dbWith(null)
  assert.strictEqual(await disposable.refuses(empty, 'probe-crash@example.com'), true)
  assert.strictEqual(await disposable.refuses(empty, 'invalid-probe-test@example.invalid'), true)
  assert.strictEqual(await disposable.refusesReserved('crash-g3@example.com'), true)
  assert.strictEqual(await disposable.refusesReserved('x@example.invalid'), true)
  assert.strictEqual(await disposable.refusesReserved(THROWAWAY), false)
  assert.strictEqual(await disposable.refusesReserved(ORDINARY), false)

  reset({ [disposable.FLAG]: false })
  assert.strictEqual(await disposable.refusesReserved('crash-g3@example.com'), false)
  assert.strictEqual(await disposable.refuses(empty, 'probe-crash@example.com'), false)
})

test('real domains containing example or test words are not treated as reserved test domains', async () => {
  reset({})
  for (const email of ['ana@myexample.com', 'ion@test-firma.ro', 'ion@speedtest.net', 'ion@contest.ro', 'ion@example.ro', 'x@localhost', '']) {
    assert.strictEqual(disposable.isReservedTestDomain(email), false, String(email))
    assert.strictEqual(await disposable.refusesReserved(email), false, String(email))
  }
  assert.strictEqual(flagReads, 0)
})
