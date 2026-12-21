// node --test tests/js/*.test.js
//
// Withdrawal from the contract: the 14 days as Regulation 1182/71 counts
// them, and the function against a stub Stripe. A real refund needs a live
// (or test-mode) Stripe key; nothing here talks to Stripe.
const test = require('node:test')
const assert = require('node:assert')
const w = require('../../lib/server/withdrawal')

const at = iso => new Date(iso)

test('the 14 days start the day after payment and end at midnight Bucharest time', () => {
  // Paid Monday 5 October (EEST, +3): the last day is Monday the 19th.
  assert.strictEqual(w.withdrawalDeadline(at('2026-10-05T07:00:00Z')).toISOString(), '2026-10-19T21:00:00.000Z')
  // 01:30 in Bucharest is already the 6th, even though UTC still says the 5th.
  assert.strictEqual(w.withdrawalDeadline(at('2026-10-05T22:30:00Z')).toISOString(), '2026-10-20T21:00:00.000Z')
})

test('a last day on a weekend moves to Monday, across the winter time change', () => {
  // Paid Saturday 10 October: day 14 is Saturday the 24th, so Monday the 26th
  // is the last day, and by then Romania is on +2.
  assert.strictEqual(w.withdrawalDeadline(at('2026-10-10T09:00:00Z')).toISOString(), '2026-10-26T22:00:00.000Z')
})

test('a last day on a public holiday moves to the next working day', () => {
  // Paid 16 November: day 14 is 30 November (Sf. Andrei), then 1 December.
  assert.strictEqual(w.withdrawalDeadline(at('2026-11-16T09:00:00Z')).toISOString(), '2026-12-02T22:00:00.000Z')
  assert.strictEqual(w.orthodoxEaster(2026).toISOString().slice(0, 10), '2026-04-12')
  assert.strictEqual(w.orthodoxEaster(2027).toISOString().slice(0, 10), '2027-05-02')
  assert.strictEqual(w.isNonWorkingDay(new Date(Date.UTC(2026, 3, 13))), true)  // Easter Monday
  assert.strictEqual(w.isNonWorkingDay(new Date(Date.UTC(2026, 3, 10))), true)  // Good Friday
  assert.strictEqual(w.isNonWorkingDay(new Date(Date.UTC(2026, 5, 1))), true)   // Whit Monday and 1 June
  assert.strictEqual(w.isNonWorkingDay(new Date(Date.UTC(2026, 9, 21))), false)
})

// ── Stub Stripe and Mongo ────────────────────────────────────────────────

const USER = { id: 'u-ana', email: 'ana@example.com', subscriptionId: 'sub_ana', stripeCustomerId: 'cus_ana' }
const PAID = at('2026-10-20T09:00:00Z')

function fakeStripe({ invoices, payments, refunds = [], subStatus = 'active', failRefund } = {}) {
  const calls = []
  return {
    calls,
    invoices: {
      list: async params => {
        calls.push(['invoices.list', params])
        return { data: invoices || [{ id: 'in_first', amount_paid: 1815, currency: 'eur', status_transitions: { paid_at: PAID.getTime() / 1000 }, created: 1 }] }
      },
    },
    invoicePayments: {
      list: async params => {
        calls.push(['invoicePayments.list', params])
        return { data: payments || [{ status: 'paid', payment: { type: 'payment_intent', payment_intent: 'pi_first' } }] }
      },
    },
    subscriptions: {
      retrieve: async id => { calls.push(['sub.retrieve', id]); return { id, status: subStatus } },
      cancel: async (id, params) => { calls.push(['sub.cancel', id, params]); return { id, status: 'canceled' } },
    },
    refunds: {
      list: async params => { calls.push(['refunds.list', params]); return { data: refunds } },
      create: async (params, opts) => {
        calls.push(['refunds.create', params, opts])
        if (failRefund) throw Object.assign(new Error('card_declined'), { type: 'StripeCardError' })
        return { id: 're_1', status: 'pending', amount: 1815 }
      },
    },
  }
}

function fakeDb(rows = []) {
  const calls = []
  const store = rows.map(r => ({ ...r }))
  const match = (row, filter) => Object.entries(filter).every(([k, v]) => row[k] === v)
  const db = {
    calls,
    store,
    collection: name => ({
      createIndex: async () => 'subscriptionId_1',
      findOne: async filter => store.find(r => match(r, filter)) || null,
      insertOne: async doc => {
        calls.push(['insertOne', name, { ...doc }])
        if (store.some(r => r.subscriptionId === doc.subscriptionId)) throw Object.assign(new Error('E11000'), { code: 11000 })
        store.push(doc)
        return { insertedId: 'x' }
      },
      findOneAndUpdate: async (filter, update) => {
        const row = store.find(r => match(r, filter))
        if (!row) return null
        Object.assign(row, update.$set)
        return row
      },
      updateOne: async (filter, update) => {
        calls.push(['updateOne', name, filter, update])
        const row = store.find(r => match(r, filter))
        if (row) Object.assign(row, update.$set)
        return { modifiedCount: row ? 1 : 0 }
      },
    }),
  }
  return db
}

function mailbox() {
  const sent = []
  return { sent, send: async (to, message) => { sent.push({ to, subject: message.subject, text: message.text }); return true } }
}

const IN_WINDOW = at('2026-10-26T10:00:00Z')

test('eligibility: inside the window, with the amount and the deadline', async () => {
  const out = await w.eligibility(fakeDb(), fakeStripe(), USER, IN_WINDOW)
  assert.strictEqual(out.eligible, true)
  assert.strictEqual(out.amount, 1815)
  assert.strictEqual(out.paidAt.getTime(), PAID.getTime())
  assert.strictEqual(out.deadline.toISOString(), '2026-11-03T22:00:00.000Z')
})

test('eligibility: not shown after the deadline, without a subscription, or once withdrawn', async () => {
  assert.deepStrictEqual(await w.eligibility(fakeDb(), fakeStripe(), USER, at('2026-11-03T22:00:00Z')),
    { eligible: false, reason: 'expired', deadline: at('2026-11-03T22:00:00Z') })
  assert.strictEqual((await w.eligibility(fakeDb(), fakeStripe(), { id: 'u2', email: 'x@y.z' }, IN_WINDOW)).reason, 'no-subscription')
  const done = fakeDb([{ subscriptionId: 'sub_ana', status: 'completed', at: IN_WINDOW }])
  assert.strictEqual((await w.eligibility(done, fakeStripe(), USER, IN_WINDOW)).reason, 'withdrawn')
  assert.strictEqual((await w.eligibility(fakeDb(), null, USER, IN_WINDOW)).reason, 'stripe-unavailable')
})

test('the oldest paid invoice is the first payment, whatever order Stripe lists them in', async () => {
  const stripe = fakeStripe({
    invoices: [
      { id: 'in_renewal', amount_paid: 2900, status_transitions: { paid_at: PAID.getTime() / 1000 + 30 * 86400 } },
      { id: 'in_first', amount_paid: 1815, status_transitions: { paid_at: PAID.getTime() / 1000 } },
    ],
  })
  const first = await w.findFirstPayment(stripe, 'sub_ana')
  assert.strictEqual(first.invoiceId, 'in_first')
  assert.deepStrictEqual(stripe.calls[0], ['invoices.list', { subscription: 'sub_ana', status: 'paid', limit: 100 }])
})

test('withdrawing records the statement, acknowledges it, cancels now and refunds the whole first payment', async () => {
  const db = fakeDb()
  const stripe = fakeStripe()
  const mail = mailbox()
  const out = await w.withdraw(db, stripe, USER, { name: ' Ana Pop ', now: IN_WINDOW, send: mail.send, notifyTo: 'ops@example.com' })

  const recorded = db.calls.find(c => c[0] === 'insertOne')[2]
  assert.strictEqual(recorded.status, 'processing')
  assert.strictEqual(recorded.name, 'Ana Pop')
  assert.strictEqual(recorded.statement, w.STATEMENT)
  assert.strictEqual(recorded.at.getTime(), IN_WINDOW.getTime())

  assert.deepStrictEqual(stripe.calls.find(c => c[0] === 'sub.cancel'), ['sub.cancel', 'sub_ana', { invoice_now: false, prorate: false }])
  const refund = stripe.calls.find(c => c[0] === 'refunds.create')
  assert.deepStrictEqual(refund[1], { payment_intent: 'pi_first', reason: 'requested_by_customer', metadata: { product: 'paianjenul-pro', reason: 'withdrawal' } })
  assert.deepStrictEqual(refund[2], { idempotencyKey: 'withdrawal-refund:in_first' })

  assert.strictEqual(out.row.status, 'completed')
  assert.strictEqual(db.store[0].status, 'completed')
  assert.deepStrictEqual(out.outcome.refund, { id: 're_1', status: 'pending', amount: 1815 })

  assert.strictEqual(mail.sent[0].to, 'ana@example.com')
  assert.match(mail.sent[0].text, /Mă retrag din contractul de abonament Paianjenul Pro\./)
  assert.match(mail.sent[0].text, /26 octombrie 2026/)
  assert.match(mail.sent[0].text, /18,15/)
  assert.strictEqual(mail.sent[1].to, 'ops@example.com')
  assert.ok(!/manual/.test(mail.sent[1].subject))
})

test('the statement is on record before anything changes in Stripe', async () => {
  const db = fakeDb()
  const stripe = fakeStripe()
  let recordedBeforeCancel = null
  const origCancel = stripe.subscriptions.cancel
  stripe.subscriptions.cancel = async (...args) => {
    recordedBeforeCancel = db.store.length === 1
    return origCancel(...args)
  }
  await w.withdraw(db, stripe, USER, { name: 'Ana Pop', now: IN_WINDOW, send: mailbox().send })
  assert.strictEqual(recordedBeforeCancel, true)
})

test('without a name nothing happens', async () => {
  const stripe = fakeStripe()
  assert.deepStrictEqual(await w.withdraw(fakeDb(), stripe, USER, { name: '  ', now: IN_WINDOW }), { error: 'name-required' })
  assert.strictEqual(stripe.calls.length, 0)
})

test('after the deadline the request is refused and Stripe is not touched beyond the lookup', async () => {
  const stripe = fakeStripe()
  const out = await w.withdraw(fakeDb(), stripe, USER, { name: 'Ana Pop', now: at('2026-11-04T08:00:00Z') })
  assert.deepStrictEqual(out, { error: 'expired' })
  assert.ok(!stripe.calls.some(c => c[0] === 'sub.cancel' || c[0] === 'refunds.create'))
})

test('a refund that fails leaves a dated request, the customer still gets the confirmation, the operator is told to finish it', async () => {
  const db = fakeDb()
  const mail = mailbox()
  const out = await w.withdraw(db, fakeStripe({ failRefund: true }), USER, { name: 'Ana Pop', now: IN_WINDOW, send: mail.send, notifyTo: 'ops@example.com' })
  assert.strictEqual(out.row.status, 'failed')
  assert.strictEqual(db.store[0].status, 'failed')
  assert.strictEqual(db.store[0].error.stage, 'refund')
  assert.strictEqual(mail.sent[0].to, 'ana@example.com')
  assert.match(mail.sent[1].subject, /de terminat manual/)
})

test('a second click while the first is running is refused; a failed one can be retried without a second confirmation', async () => {
  const running = fakeDb([{ subscriptionId: 'sub_ana', status: 'processing', at: IN_WINDOW }])
  assert.deepStrictEqual(await w.withdraw(running, fakeStripe(), USER, { name: 'Ana Pop', now: IN_WINDOW, send: mailbox().send }), { error: 'in-progress' })

  const failed = fakeDb([{ subscriptionId: 'sub_ana', status: 'failed', at: IN_WINDOW, email: USER.email, name: 'Ana Pop', amount: 1815, currency: 'eur', invoiceId: 'in_first', paidAt: PAID, statement: w.STATEMENT }])
  const mail = mailbox()
  const out = await w.withdraw(failed, fakeStripe(), USER, { name: 'Ana Pop', now: IN_WINDOW, send: mail.send, notifyTo: 'ops@example.com' })
  assert.strictEqual(out.row.status, 'completed')
  assert.deepStrictEqual(mail.sent.map(m => m.to), ['ops@example.com'])
})

test('a refund Stripe already made is not made again', async () => {
  const stripe = fakeStripe({ refunds: [{ id: 're_old', status: 'succeeded', amount: 1815 }] })
  const out = await w.withdraw(fakeDb(), stripe, USER, { name: 'Ana Pop', now: IN_WINDOW, send: mailbox().send })
  assert.ok(!stripe.calls.some(c => c[0] === 'refunds.create'))
  assert.strictEqual(out.outcome.refund.id, 're_old')
})

test('an invoice from before invoice payments falls back to its own PaymentIntent', async () => {
  const stripe = fakeStripe({
    payments: [],
    invoices: [{ id: 'in_old', amount_paid: 2900, payment_intent: 'pi_old', status_transitions: { paid_at: PAID.getTime() / 1000 } }],
  })
  await w.withdraw(fakeDb(), stripe, USER, { name: 'Ana Pop', now: IN_WINDOW, send: mailbox().send })
  assert.strictEqual(stripe.calls.find(c => c[0] === 'refunds.create')[1].payment_intent, 'pi_old')
})

test('a first invoice of zero (a 100% code) cancels without a refund', async () => {
  const stripe = fakeStripe({ invoices: [{ id: 'in_free', amount_paid: 0, status_transitions: { paid_at: PAID.getTime() / 1000 } }] })
  const out = await w.withdraw(fakeDb(), stripe, USER, { name: 'Ana Pop', now: IN_WINDOW, send: mailbox().send })
  assert.ok(stripe.calls.some(c => c[0] === 'sub.cancel'))
  assert.ok(!stripe.calls.some(c => c[0] === 'refunds.create'))
  assert.strictEqual(out.outcome.refund.status, 'nothing-to-refund')
})
