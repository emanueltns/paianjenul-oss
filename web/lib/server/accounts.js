// Accounts: email sign-in links, sessions, and the one function that answers
// "is this request entitled to Pro".
//
// Identity is an email plus a single-use sign-in link. There is no password
// store, because a product this size does not need one and a leaked hash is a
// liability the site does not have to carry.
//
// Every function takes the `db` handle the caller already holds, so this
// module opens no connection of its own and the route keeps its single
// pooled client.
const crypto = require('crypto')
const disposable = require('./disposable-email')

const SESSION_COOKIE = 'paianjen_session'
const TOKEN_TTL_MS = 15 * 60 * 1000        // sign-in link: 15 minutes, single use
const SESSION_TTL_MS = 30 * 24 * 3600_000  // session: 30 days

// Indexes are created once per lambda instance, not once per request.
let indexesEnsured = false

async function ensureIndexes(db) {
  if (indexesEnsured) return
  await Promise.all([
    db.collection('users').createIndex({ email: 1 }, { unique: true }),
    db.collection('users').createIndex({ stripeCustomerId: 1 }, { sparse: true }),
    // TTL sweeps expired rows, so a stale link or session cannot be replayed
    // months later out of a forgotten backup.
    db.collection('authTokens').createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
    db.collection('authTokens').createIndex({ tokenHash: 1 }, { unique: true }),
    db.collection('sessions').createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
    db.collection('sessions').createIndex({ sessionHash: 1 }, { unique: true }),
  ]).catch(() => {})
  indexesEnsured = true
}

function randomSecret() {
  return crypto.randomBytes(32).toString('base64url')
}

// Tokens and session ids are stored hashed: a database dump must not hand
// anyone a working session.
function hash(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex')
}

function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase()
}

function isValidEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
}

// ── Users ────────────────────────────────────────────────────────────────

async function findOrCreateUser(db, email) {
  await ensureIndexes(db)
  const users = db.collection('users')
  const now = new Date()
  await users.updateOne(
    { email },
    {
      $set: { lastSeenAt: now },
      $setOnInsert: {
        id: crypto.randomUUID(),
        email,
        createdAt: now,
        plan: 'free',
        entitled: false,
        subscriptionStatus: null,
      },
    },
    { upsert: true }
  )
  return users.findOne({ email })
}

// ── Sign-in links ────────────────────────────────────────────────────────

async function createSignInToken(db, userId, email) {
  await ensureIndexes(db)
  const secret = randomSecret()
  await db.collection('authTokens').insertOne({
    tokenHash: hash(secret),
    userId,
    email,
    createdAt: new Date(),
    expiresAt: new Date(Date.now() + TOKEN_TTL_MS),
    usedAt: null,
  })
  return secret
}

// Single use: the update filters on `usedAt: null`, so a link replayed from a
// mail scanner's prefetch or a forwarded email finds nothing to consume.
async function consumeSignInToken(db, secret) {
  await ensureIndexes(db)
  const res = await db.collection('authTokens').findOneAndUpdate(
    { tokenHash: hash(secret), usedAt: null, expiresAt: { $gt: new Date() } },
    { $set: { usedAt: new Date() } },
    { returnDocument: 'after' }
  )
  // Driver 6 returns the document itself; older drivers wrap it in `{ value }`.
  if (!res) return null
  return res.value !== undefined ? res.value : res
}

// ── Sessions ─────────────────────────────────────────────────────────────

async function createSession(db, userId, userAgent) {
  await ensureIndexes(db)
  const secret = randomSecret()
  await db.collection('sessions').insertOne({
    sessionHash: hash(secret),
    userId,
    createdAt: new Date(),
    expiresAt: new Date(Date.now() + SESSION_TTL_MS),
    userAgentHash: userAgent ? hash(userAgent).slice(0, 16) : null,
  })
  return secret
}

async function destroySession(db, secret) {
  if (!secret) return
  await db.collection('sessions').deleteOne({ sessionHash: hash(secret) })
}

function readSessionCookie(request) {
  const raw = request.headers.get('cookie') || ''
  for (const part of raw.split(';')) {
    const [name, ...rest] = part.trim().split('=')
    if (name === SESSION_COOKIE) return decodeURIComponent(rest.join('='))
  }
  return null
}

function sessionCookieHeader(secret, { maxAge = SESSION_TTL_MS / 1000 } = {}) {
  // Secure is dropped on plain http so the cookie still works against a local
  // dev server; production is https-only behind Vercel.
  const secure = (process.env.NEXT_PUBLIC_BASE_URL || '').startsWith('https://') ? ' Secure;' : ''
  const value = secret ? encodeURIComponent(secret) : ''
  return `${SESSION_COOKIE}=${value}; Path=/; HttpOnly;${secure} SameSite=Lax; Max-Age=${secret ? maxAge : 0}`
}

// Returns the signed-in user, or null. Session rows outlive nothing: a
// cancelled subscription is enforced here on the next request because the
// entitlement is read from the user row, not baked into a token.
async function currentUser(db, request) {
  const secret = readSessionCookie(request)
  if (!secret) return null
  const session = await db.collection('sessions').findOne({
    sessionHash: hash(secret),
    expiresAt: { $gt: new Date() },
  })
  if (!session) return null
  const user = await db.collection('users').findOne({ id: session.userId })
  // An account made on a throwaway mailbox before the block reads as signed
  // out, so its 30-day session ends now and not when the row expires.
  return (await disposable.locksOut(user)) ? null : user
}

// ── Entitlement ──────────────────────────────────────────────────────────

// The single place Pro access is decided. A paid account is the real answer;
// PRO_ACCESS_KEYS survives as a documented owner comp override, because keys
// already handed out must not stop working the day checkout ships. It grants
// the same access but creates no account and no billing row.
function hasCompKey(request) {
  const key = request.headers.get('x-pro-key')
  if (!key) return false
  const keys = (process.env.PRO_ACCESS_KEYS || '').split(',').map(s => s.trim()).filter(Boolean)
  if (!keys.length) return false
  // Constant-time compare so the rate limiter is the only thing a guesser can
  // learn from.
  const candidate = hash(key)
  return keys.some(k => crypto.timingSafeEqual(Buffer.from(hash(k)), Buffer.from(candidate)))
}

async function resolveEntitlement(db, request) {
  if (hasCompKey(request)) return { pro: true, source: 'comp-key', user: null }
  const user = await currentUser(db, request)
  if (!user) return { pro: false, source: 'anonymous', user: null }
  return { pro: !!user.entitled, source: user.entitled ? 'subscription' : 'free', user }
}

// The rate limiter asks on every upstream call, so it reads the plan through
// a one-minute memory keyed by the session hash rather than from Mongo each
// time. A cancelled plan keeps the higher ceiling for at most that minute,
// which is why nothing that gates access may read it. A failed lookup answers
// Free and is not remembered, so a Mongo outage never fails the registry proxy.
const PRO_CACHE_TTL_MS = 60_000
const PRO_CACHE_MAX = 10_000 // a flood of made-up cookies cannot grow it without bound
const proCache = new Map()   // session hash -> { pro, expires }

async function proForRateLimit(request, getDb) {
  if (hasCompKey(request)) return true
  const secret = readSessionCookie(request)
  if (!secret) return false
  const key = hash(secret)
  const cached = proCache.get(key)
  if (cached && cached.expires > Date.now()) return cached.pro
  let pro
  try {
    pro = (await resolveEntitlement(await getDb(), request)).pro
  } catch (err) {
    console.warn('Rate limit entitlement lookup failed:', err.message)
    return false
  }
  if (proCache.size >= PRO_CACHE_MAX) proCache.clear()
  proCache.set(key, { pro, expires: Date.now() + PRO_CACHE_TTL_MS })
  return pro
}

// Public shape of an account. Never leaks the Stripe customer id, which is
// enough to open someone else's billing portal if it ever reaches a client.
function publicUser(user) {
  if (!user) return null
  return {
    email: user.email,
    plan: user.entitled ? 'pro' : 'free',
    subscriptionStatus: user.subscriptionStatus || null,
    currentPeriodEnd: user.currentPeriodEnd || null,
    cancelAt: user.cancelAt || null,
    paymentFailedAt: user.paymentFailedAt || null,
    hasBilling: !!user.stripeCustomerId,
  }
}

module.exports = {
  SESSION_COOKIE,
  TOKEN_TTL_MS,
  SESSION_TTL_MS,
  ensureIndexes,
  normalizeEmail,
  isValidEmail,
  findOrCreateUser,
  createSignInToken,
  consumeSignInToken,
  createSession,
  destroySession,
  readSessionCookie,
  sessionCookieHeader,
  currentUser,
  hasCompKey,
  resolveEntitlement,
  proForRateLimit,
  publicUser,
  hash,
}
