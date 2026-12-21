// Account deletion (GDPR Art. 17), started by the signed-in user on /cont.
//
// Stripe goes first: if the subscription cannot be cancelled, nothing is
// deleted, because a deleted account with a live subscription would keep
// charging a card nobody can manage any more. Then every collection keyed to
// the account, with sessions and the user row last, so a failure halfway
// leaves the user signed in and able to retry.
//
// What stays, and why: billingEvents (Stripe event ids and types, no
// personal data); withdrawals, stripped of name, email and
// account id (proof the first payment was refunded); invoices and payments
// live in Stripe, which must keep them for tax law.
const crypto = require('crypto')

const escapeRegex = s => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

// Order matters: the auth rows and the account itself come last.
const USER_KEYED = [
  ['watchlists', u => ({ userId: u.id })],
  ['investigations', u => ({ ownerId: u.id })],
  ['lookup_usage', u => ({ userId: u.id })],
  ['mcp_rate', u => ({ _id: { $regex: `^${escapeRegex(u.id)}:` } })],
  ['subscribers', u => ({ email: u.email })],
  ['leads', u => ({ email: u.email })],
  ['ad_requests', u => ({ contact: u.email })],
  ['api_keys', u => ({ userId: u.id })],
  ['oauth_codes', u => ({ userId: u.id })],
  ['oauth_tokens', u => ({ userId: u.id })],
  ['oauth_grants', u => ({ userId: u.id })],
  ['email_codes', u => ({ email: u.email })],
  ['authTokens', u => ({ $or: [{ userId: u.id }, { email: u.email }] })],
  ['sessions', u => ({ userId: u.id })],
  ['users', u => ({ id: u.id })],
]

const KEPT = [
  'Plățile și facturile rămân în Stripe, care trebuie să le păstreze pentru legea fiscală. La noi rămân doar identificatorii evenimentelor de plată, fără email sau nume.',
  'Dacă te-ai retras din contract, rămâne dovada rambursării, fără numele, emailul sau contul tău.',
]

const missing = err => err && (err.code === 'resource_missing' || err.statusCode === 404)

// Cancels the subscription now, without a refund for the rest of the period,
// then deletes the customer. The Stripe account is shared with other
// products, so only a customer our checkout tagged with this account's id
// is deleted.
async function closeStripe(stripe, user) {
  const out = { subscription: 'none', customer: 'none' }
  if (!user.stripeCustomerId && !user.subscriptionId) return out
  if (!stripe) throw Object.assign(new Error('Stripe is not configured'), { code: 'stripe_unavailable' })

  if (user.subscriptionId) {
    try {
      const sub = await stripe.subscriptions.retrieve(user.subscriptionId)
      if (['canceled', 'incomplete_expired'].includes(sub.status)) {
        out.subscription = 'already-ended'
      } else {
        await stripe.subscriptions.cancel(user.subscriptionId, { invoice_now: false, prorate: false })
        out.subscription = 'cancelled'
      }
    } catch (err) {
      if (!missing(err)) throw err
      out.subscription = 'already-gone'
    }
  }

  if (user.stripeCustomerId) {
    try {
      const customer = await stripe.customers.retrieve(user.stripeCustomerId)
      if (customer.deleted) {
        out.customer = 'already-gone'
      } else if (!customer.metadata || customer.metadata.userId !== user.id) {
        out.customer = 'not-ours'
      } else {
        await stripe.customers.del(user.stripeCustomerId)
        out.customer = 'deleted'
      }
    } catch (err) {
      if (!missing(err)) throw err
      out.customer = 'already-gone'
    }
  }
  return out
}

// Feedback rows double as the public requests board, so their likes go too.
async function eraseFeedback(db, user) {
  const filter = { $or: [{ userId: user.id }, { email: user.email }] }
  const ids = (await db.collection('feedback').find(filter, { projection: { _id: 1 } }).toArray()).map(r => r._id)
  if (!ids.length) return { feedback: 0, feedback_likes: 0 }
  const likes = await db.collection('feedback_likes').deleteMany({ feedbackId: { $in: ids } })
  const rows = await db.collection('feedback').deleteMany({ _id: { $in: ids } })
  return { feedback: rows.deletedCount, feedback_likes: likes.deletedCount }
}

// Returns { ref, deleted, stripe, kept }. The log row and the console line
// carry counts and a random reference, never the id or the email.
async function eraseAccount(db, user, stripe) {
  let stripeOutcome
  try {
    stripeOutcome = await closeStripe(stripe, user)
  } catch (err) {
    err.stage = 'stripe'
    throw err
  }
  const deleted = await eraseFeedback(db, user)
  const stripped = await db.collection('withdrawals').updateMany(
    { userId: user.id }, { $unset: { userId: '', email: '', name: '' } })
  deleted.withdrawals_minimised = stripped.modifiedCount
  for (const [name, filterFor] of USER_KEYED) {
    const res = await db.collection(name).deleteMany(filterFor(user))
    deleted[name] = res.deletedCount
  }
  const ref = crypto.randomBytes(6).toString('hex')
  await db.collection('deletion_log').insertOne({ ref, at: new Date(), deleted, stripe: stripeOutcome })
  console.log(`Account deleted, ref ${ref}`, JSON.stringify({ deleted, stripe: stripeOutcome }))
  return { ref, deleted, stripe: stripeOutcome, kept: KEPT }
}

module.exports = { USER_KEYED, KEPT, closeStripe, eraseAccount }
