// Right of withdrawal from a Pro subscription (OUG 34/2014 art. 9), with the
// "withdraw from the contract here" function OUG 18/2026 requires online from
// 19 June 2026 (report item A11).
//
// A consumer has 14 days from the first payment, and /termeni section 6
// promises the whole first payment back on the same card. The statement is
// recorded and acknowledged before Stripe is touched, so a Stripe failure
// leaves a dated request the operator finishes by hand, never a lost one.
const mail = require('./mail')

const TZ = 'Europe/Bucharest'
const WINDOW_DAYS = 14
const STATEMENT = 'Mă retrag din contractul de abonament Paianjenul Pro.'
const PRODUCT = 'paianjenul-pro'

const DAY_MS = 86400000

// ── The 14 days ──────────────────────────────────────────────────────────
// Counted as Regulation 1182/71 says, which the Consumer Rights Directive
// applies: the day of payment does not count, the period ends at midnight
// (Bucharest) after its last day, and a last day on a weekend or a Romanian
// public holiday moves to the next working day.

const ymdFormat = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' })
const clockFormat = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })

// A calendar day as a UTC date at 00:00, so day arithmetic never meets DST.
function bucharestDay(instant) {
  const [y, m, d] = ymdFormat.format(instant).split('-').map(Number)
  return new Date(Date.UTC(y, m - 1, d))
}

const addDays = (day, n) => new Date(day.getTime() + n * DAY_MS)

// Orthodox Easter for 1900-2099: the Julian computus, then +13 days.
function orthodoxEaster(year) {
  const d = (19 * (year % 19) + 15) % 30
  const e = (2 * (year % 4) + 4 * (year % 7) - d + 34) % 7
  const month = Math.floor((d + e + 114) / 31)
  const day = ((d + e + 114) % 31) + 1
  return addDays(new Date(Date.UTC(year, month - 1, day)), 13)
}

// Codul muncii art. 139.
const FIXED_HOLIDAYS = ['01-01', '01-02', '01-06', '01-07', '01-24', '05-01', '06-01', '08-15', '11-30', '12-01', '12-25', '12-26']

function isNonWorkingDay(day) {
  const dow = day.getUTCDay()
  if (dow === 0 || dow === 6) return true
  if (FIXED_HOLIDAYS.includes(day.toISOString().slice(5, 10))) return true
  const easter = orthodoxEaster(day.getUTCFullYear())
  // Good Friday, Easter Monday and Whit Monday; the Sundays are weekends.
  return [-2, 1, 50].some(n => addDays(easter, n).getTime() === day.getTime())
}

// The UTC instant of 00:00 in Bucharest on a calendar day: +2 in winter, +3
// in summer, so try both and keep the one the clock agrees with.
function bucharestMidnight(day) {
  for (const offsetHours of [2, 3]) {
    const t = new Date(day.getTime() - offsetHours * 3600000)
    if (bucharestDay(t).getTime() === day.getTime() && clockFormat.format(t) === '00:00') return t
  }
  return new Date(day.getTime() - 2 * 3600000)
}

// The first instant at which the right has lapsed.
function withdrawalDeadline(paidAt) {
  let last = addDays(bucharestDay(paidAt), WINDOW_DAYS)
  while (isNonWorkingDay(last)) last = addDays(last, 1)
  return bucharestMidnight(addDays(last, 1))
}

// ── Stripe ───────────────────────────────────────────────────────────────

const idOf = v => (!v ? null : typeof v === 'string' ? v : v.id || null)
const paidAtOf = inv => (inv.status_transitions && inv.status_transitions.paid_at) || inv.created

// The oldest paid invoice of the subscription is the payment the 14 days
// run from. A zero invoice (a 100% promotion code) still starts them.
async function findFirstPayment(stripe, subscriptionId) {
  const list = await stripe.invoices.list({ subscription: subscriptionId, status: 'paid', limit: 100 })
  const first = list.data.slice().sort((a, b) => paidAtOf(a) - paidAtOf(b))[0]
  if (!first) return null
  return {
    invoiceId: first.id,
    paidAt: new Date(paidAtOf(first) * 1000),
    amount: first.amount_paid || 0,
    currency: first.currency || 'eur',
    legacy: { payment_intent: idOf(first.payment_intent), charge: idOf(first.charge) },
  }
}

// From API 2025-03-31 an invoice no longer names its PaymentIntent; the
// invoice payments do. The old fields stay as the fallback.
async function refundTarget(stripe, first) {
  const payments = await stripe.invoicePayments.list({ invoice: first.invoiceId, limit: 10 })
  for (const p of payments.data) {
    if (p.status && p.status !== 'paid') continue
    const pi = idOf(p.payment && p.payment.payment_intent)
    if (pi) return { payment_intent: pi }
    const charge = idOf(p.payment && p.payment.charge)
    if (charge) return { charge }
  }
  if (first.legacy.payment_intent) return { payment_intent: first.legacy.payment_intent }
  if (first.legacy.charge) return { charge: first.legacy.charge }
  return null
}

async function cancelNow(stripe, subscriptionId) {
  const sub = await stripe.subscriptions.retrieve(subscriptionId)
  if (['canceled', 'incomplete_expired'].includes(sub.status)) return 'already-ended'
  await stripe.subscriptions.cancel(subscriptionId, { invoice_now: false, prorate: false })
  return 'cancelled'
}

// Idempotency keys expire after a day, so a retry also looks for a refund
// that already went through before asking for another.
async function refundFirstPayment(stripe, first) {
  if (!first.amount) return { status: 'nothing-to-refund', amount: 0 }
  const target = await refundTarget(stripe, first)
  if (!target) throw Object.assign(new Error('First payment has no PaymentIntent or charge'), { stage: 'refund' })
  const earlier = await stripe.refunds.list({ ...target, limit: 10 })
  const done = earlier.data.find(r => ['succeeded', 'pending', 'requires_action'].includes(r.status))
  if (done) return { id: done.id, status: done.status, amount: done.amount }
  const refund = await stripe.refunds.create(
    { ...target, reason: 'requested_by_customer', metadata: { product: PRODUCT, reason: 'withdrawal' } },
    { idempotencyKey: `withdrawal-refund:${first.invoiceId}` }
  )
  return { id: refund.id, status: refund.status, amount: refund.amount }
}

// ── The function ─────────────────────────────────────────────────────────

// { eligible, paidAt, deadline, amount, currency } or { eligible: false, reason }.
async function eligibility(db, stripe, user, now = new Date()) {
  if (!user || !user.subscriptionId) return { eligible: false, reason: 'no-subscription' }
  const row = await db.collection('withdrawals').findOne({ subscriptionId: user.subscriptionId })
  if (row && row.status === 'completed') return { eligible: false, reason: 'withdrawn', at: row.at }
  if (!stripe) return { eligible: false, reason: 'stripe-unavailable' }
  const first = await findFirstPayment(stripe, user.subscriptionId)
  if (!first) return { eligible: false, reason: 'no-payment' }
  const deadline = withdrawalDeadline(first.paidAt)
  if (now.getTime() >= deadline.getTime()) return { eligible: false, reason: 'expired', deadline }
  return { eligible: true, paidAt: first.paidAt, deadline, amount: first.amount, currency: first.currency, first }
}

// Records the statement (the insert is also the claim against a double
// click), acknowledges it by email, then cancels and refunds. The statement
// carries the consumer's name, the contract and the address the
// confirmation goes to, as OUG 18/2026 lists. Returns { row, outcome } or
// { error }.
async function withdraw(db, stripe, user, { name, now = new Date(), send = mail.sendEmail, notifyTo = null } = {}) {
  const fullName = String(name || '').trim().slice(0, 200)
  if (!fullName) return { error: 'name-required' }
  const check = await eligibility(db, stripe, user, now)
  if (!check.eligible) return { error: check.reason }
  const { first } = check

  const col = db.collection('withdrawals')
  await col.createIndex({ subscriptionId: 1 }, { unique: true }).catch(() => {})
  let row = {
    userId: user.id,
    email: user.email,
    name: fullName,
    subscriptionId: user.subscriptionId,
    invoiceId: first.invoiceId,
    paidAt: first.paidAt,
    amount: first.amount,
    currency: first.currency,
    statement: STATEMENT,
    at: now,
    status: 'processing',
  }
  try {
    await col.insertOne(row)
  } catch (err) {
    if (err.code !== 11000) throw err
    // Only a failed earlier attempt may be taken over; one still running is not.
    const retried = await col.findOneAndUpdate(
      { subscriptionId: user.subscriptionId, status: 'failed' },
      { $set: { status: 'processing', retriedAt: now } },
      { returnDocument: 'after' }
    )
    row = retried && (retried.value !== undefined ? retried.value : retried)
    if (!row) return { error: 'in-progress' }
  }

  if (!row.retriedAt) await send(row.email, mail.buildWithdrawalReceivedEmail(row))

  const outcome = { subscription: null, refund: null }
  try {
    outcome.subscription = await cancelNow(stripe, row.subscriptionId)
    outcome.refund = await refundFirstPayment(stripe, first)
    await col.updateOne({ subscriptionId: row.subscriptionId }, {
      $set: { status: 'completed', completedAt: new Date(), subscription: outcome.subscription, refund: outcome.refund },
      $unset: { error: '' },
    })
    row.status = 'completed'
  } catch (err) {
    const stage = err.stage || (outcome.subscription ? 'refund' : 'cancel')
    console.error(`Withdrawal ${row.subscriptionId} stopped at ${stage}:`, err.message)
    await col.updateOne({ subscriptionId: row.subscriptionId }, {
      $set: { status: 'failed', error: { stage, message: String(err.message).slice(0, 300), at: new Date() } },
    })
    row.status = 'failed'
    outcome.failedAt = stage
  }
  if (notifyTo) await send(notifyTo, mail.buildWithdrawalOperatorEmail(row, outcome))
  return { row, outcome }
}

module.exports = {
  TZ,
  WINDOW_DAYS,
  STATEMENT,
  withdrawalDeadline,
  isNonWorkingDay,
  orthodoxEaster,
  findFirstPayment,
  refundTarget,
  eligibility,
  withdraw,
}
