// node --test tests/js/*.test.js
//
// Account deletion: which collections are erased and by which key, that
// Stripe is closed before anything is deleted, and that the log of the
// deletion carries no personal data.
const test = require('node:test')
const assert = require('node:assert')
const { ObjectId } = require('mongodb')
const erasure = require('../../lib/server/erasure')

const USER = {
  id: '6f1c2d3e-0000-4000-8000-000000000001',
  email: 'ana@example.com',
  stripeCustomerId: 'cus_ana',
  subscriptionId: 'sub_ana',
}

// Records every call in order. Every deleteMany "deletes" one row.
function fakeDb({ feedbackIds = [] } = {}) {
  const calls = []
  const db = {
    collection: name => ({
      deleteMany: async filter => { calls.push({ op: 'deleteMany', name, filter }); return { deletedCount: 1 } },
      find: (filter) => ({
        toArray: async () => { calls.push({ op: 'find', name, filter }); return feedbackIds.map(_id => ({ _id })) },
      }),
      insertOne: async doc => { calls.push({ op: 'insertOne', name, doc }); return { insertedId: 'x' } },
      updateMany: async (filter, update) => { calls.push({ op: 'updateMany', name, filter, update }); return { modifiedCount: 1 } },
    }),
  }
  return { db, calls }
}

function fakeStripe({ subStatus = 'active', customer = { id: 'cus_ana', metadata: { userId: USER.id } }, fail } = {}) {
  const calls = []
  const maybeFail = (op) => { if (fail && fail[op]) throw fail[op] }
  return {
    calls,
    subscriptions: {
      retrieve: async id => { calls.push(['sub.retrieve', id]); maybeFail('subRetrieve'); return { id, status: subStatus } },
      cancel: async (id, params) => { calls.push(['sub.cancel', id, params]); maybeFail('subCancel'); return { id, status: 'canceled' } },
    },
    customers: {
      retrieve: async id => { calls.push(['cus.retrieve', id]); maybeFail('cusRetrieve'); return customer },
      del: async id => { calls.push(['cus.del', id]); return { id, deleted: true } },
    },
  }
}

const notFound = () => Object.assign(new Error('No such resource'), { code: 'resource_missing', statusCode: 404 })

test('every user-keyed collection from the audit is erased', async () => {
  const { db, calls } = fakeDb({ feedbackIds: [new ObjectId()] })
  await erasure.eraseAccount(db, USER, fakeStripe())
  const erased = new Set(calls.filter(c => c.op === 'deleteMany').map(c => c.name))
  for (const name of ['users', 'sessions', 'watchlists', 'investigations', 'oauth_grants', 'api_keys',
    'lookup_usage', 'feedback', 'subscribers', 'oauth_tokens', 'oauth_codes', 'authTokens', 'email_codes',
    'leads', 'feedback_likes', 'mcp_rate', 'ad_requests']) {
    assert.ok(erased.has(name), `${name} is erased`)
  }
})

test('rows are matched by the account id, or by its email where that is the only key', async () => {
  const { db, calls } = fakeDb()
  await erasure.eraseAccount(db, USER, fakeStripe())
  const filter = name => calls.find(c => c.op === 'deleteMany' && c.name === name).filter
  assert.deepStrictEqual(filter('users'), { id: USER.id })
  assert.deepStrictEqual(filter('sessions'), { userId: USER.id })
  assert.deepStrictEqual(filter('investigations'), { ownerId: USER.id })
  assert.deepStrictEqual(filter('subscribers'), { email: USER.email })
  assert.deepStrictEqual(filter('authTokens'), { $or: [{ userId: USER.id }, { email: USER.email }] })
  assert.ok(new RegExp(filter('mcp_rate')._id.$regex).test(`${USER.id}:29400000`))
  assert.ok(!new RegExp(filter('mcp_rate')._id.$regex).test(`other-user:29400000`))
  const feedbackFind = calls.find(c => c.op === 'find' && c.name === 'feedback').filter
  assert.deepStrictEqual(feedbackFind, { $or: [{ userId: USER.id }, { email: USER.email }] })
})

test('a deleted request takes its likes on the public board with it', async () => {
  const ids = [new ObjectId(), new ObjectId()]
  const { db, calls } = fakeDb({ feedbackIds: ids })
  await erasure.eraseAccount(db, USER, fakeStripe())
  const likes = calls.find(c => c.op === 'deleteMany' && c.name === 'feedback_likes')
  assert.deepStrictEqual(likes.filter, { feedbackId: { $in: ids } })
})

test('a withdrawal stays as proof of the refund, without the name, email or account id', async () => {
  const { db, calls } = fakeDb()
  const out = await erasure.eraseAccount(db, USER, fakeStripe())
  assert.ok(!calls.some(c => c.op === 'deleteMany' && c.name === 'withdrawals'))
  const strip = calls.find(c => c.op === 'updateMany' && c.name === 'withdrawals')
  assert.deepStrictEqual(strip.filter, { userId: USER.id })
  assert.deepStrictEqual(strip.update, { $unset: { userId: '', email: '', name: '' } })
  assert.ok(out.kept.some(line => /retras din contract/.test(line)))
})

test('the session and the account row go last, so a failure halfway can be retried', async () => {
  const { db, calls } = fakeDb()
  await erasure.eraseAccount(db, USER, fakeStripe())
  const order = calls.filter(c => c.op === 'deleteMany').map(c => c.name)
  assert.deepStrictEqual(order.slice(-2), ['sessions', 'users'])
})

test('billing events are kept', async () => {
  const { db, calls } = fakeDb()
  const out = await erasure.eraseAccount(db, USER, fakeStripe())
  const touched = calls.filter(c => c.op === 'deleteMany').map(c => c.name)
  assert.ok(!touched.includes('billingEvents'))
  assert.ok(out.kept.some(line => /Stripe/.test(line) && /legea fiscală/.test(line)))
})

test('an active subscription is cancelled now and our Stripe customer is deleted, before any row', async () => {
  const { db } = fakeDb()
  const stripe = fakeStripe()
  let stripeDoneBeforeFirstDelete = null
  const watched = {
    collection: name => {
      const col = db.collection(name)
      return {
        ...col,
        deleteMany: async filter => {
          if (stripeDoneBeforeFirstDelete === null) stripeDoneBeforeFirstDelete = stripe.calls.some(c => c[0] === 'cus.del')
          return col.deleteMany(filter)
        },
      }
    },
  }
  const out = await erasure.eraseAccount(watched, USER, stripe)
  assert.deepStrictEqual(stripe.calls.find(c => c[0] === 'sub.cancel'), ['sub.cancel', 'sub_ana', { invoice_now: false, prorate: false }])
  assert.deepStrictEqual(stripe.calls.find(c => c[0] === 'cus.del'), ['cus.del', 'cus_ana'])
  assert.deepStrictEqual(out.stripe, { subscription: 'cancelled', customer: 'deleted' })
  assert.strictEqual(stripeDoneBeforeFirstDelete, true)
})

test('a Stripe customer another product created is left alone', async () => {
  const { db } = fakeDb()
  const stripe = fakeStripe({ customer: { id: 'cus_ana', metadata: { userId: 'someone-else' } } })
  const out = await erasure.eraseAccount(db, USER, stripe)
  assert.strictEqual(out.stripe.customer, 'not-ours')
  assert.ok(!stripe.calls.some(c => c[0] === 'cus.del'))
})

test('an ended subscription is not cancelled again, and a vanished customer is not an error', async () => {
  const { db } = fakeDb()
  const stripe = fakeStripe({ subStatus: 'canceled', fail: { cusRetrieve: notFound() } })
  const out = await erasure.eraseAccount(db, USER, stripe)
  assert.ok(!stripe.calls.some(c => c[0] === 'sub.cancel'))
  assert.deepStrictEqual(out.stripe, { subscription: 'already-ended', customer: 'already-gone' })
})

test('when Stripe fails, nothing is deleted and the error says it stopped at Stripe', async () => {
  const { db, calls } = fakeDb()
  const stripe = fakeStripe({ fail: { subCancel: Object.assign(new Error('api down'), { statusCode: 500 }) } })
  await assert.rejects(erasure.eraseAccount(db, USER, stripe), err => err.stage === 'stripe')
  assert.strictEqual(calls.length, 0)
})

test('a paying account with Stripe unconfigured is refused rather than half deleted', async () => {
  const { db, calls } = fakeDb()
  await assert.rejects(erasure.eraseAccount(db, USER, null), err => err.stage === 'stripe')
  assert.strictEqual(calls.length, 0)
})

test('an account that never paid needs no Stripe at all', async () => {
  const { db } = fakeDb()
  const out = await erasure.eraseAccount(db, { id: 'u2', email: 'free@example.com' }, null)
  assert.deepStrictEqual(out.stripe, { subscription: 'none', customer: 'none' })
})

test('the deletion log holds counts and a reference, never the id or the email', async () => {
  const { db, calls } = fakeDb()
  const out = await erasure.eraseAccount(db, USER, fakeStripe())
  const log = calls.find(c => c.op === 'insertOne' && c.name === 'deletion_log').doc
  assert.match(log.ref, /^[0-9a-f]{12}$/)
  assert.strictEqual(log.ref, out.ref)
  assert.ok(log.at instanceof Date)
  const text = JSON.stringify(log)
  assert.ok(!text.includes(USER.id))
  assert.ok(!text.includes(USER.email))
  assert.ok(!text.includes('cus_ana'))
})
