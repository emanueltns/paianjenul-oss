import { ObjectId } from 'mongodb'
import { v4 as uuidv4 } from 'uuid'
import { NextResponse } from 'next/server'
import accounts from '@/lib/server/accounts'
import billing from '@/lib/server/billing'
import watchlist from '@/lib/server/watchlist'
import mail from '@/lib/server/mail'
import requestsBoard from '@/lib/server/requests'
import feedbackActions from '@/lib/server/feedback-actions'
import { connectToMongo } from '@/lib/server/mongo'
import { ANAF_BASE, anafAuthHeaders, viesCheck, companyApi } from '@/lib/server/upstream'
import oauth from '@/lib/server/oauth'
import lookup from '@/lib/server/lookup'
import proGate from '@/lib/server/pro-gate'
import nameLock from '@/lib/server/name-lock'
import { countyOnlyAnswer } from '@/lib/server/sole-trader-seat'
import admin from '@/lib/server/admin'
import erasure from '@/lib/server/erasure'
import newsletter from '@/lib/server/newsletter'
import investigations from '@/lib/server/investigations'
import withdrawal from '@/lib/server/withdrawal'
import disposable from '@/lib/server/disposable-email'
import { consentRecord } from '@/lib/newsletter-consent'


// Start of "today" in Romania as a UTC instant, DST-safe with no tz library:
// format `now` into Bucharest wall-clock parts, treat those parts as if they
// were UTC to get the offset, then apply that offset to local midnight.
function bucharestMidnight() {
  const now = new Date()
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: 'Europe/Bucharest', hour12: false,
      year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
    }).formatToParts(now).map(p => [p.type, p.value])
  )
  const asUTC = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour === '24' ? 0 : parts.hour, parts.minute, parts.second)
  const offsetMs = asUTC - now.getTime()
  return new Date(Date.UTC(parts.year, parts.month - 1, parts.day, 0, 0, 0) - offsetMs)
}

function cors(res) {
  res.headers.set('Access-Control-Allow-Origin', process.env.CORS_ORIGINS || '*')
  res.headers.set('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS')
  res.headers.set('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Pro-Key')
  return res
}

// ═══════════════════════════════════════
// Rate Limiter (in-memory, per Fluid Compute instance)
// ═══════════════════════════════════════
const RATE_LIMIT_WINDOW = 60_000 // 1 minute
const RATE_LIMIT_MAX = 30        // max 30 requests per minute per IP on /api/anaf/*
const RATE_LIMIT_MAX_PRO = 120   // subscribers and comp keys get headroom for auto deep scan
const RATE_LIMIT_MAX_AUTH = 6    // sign-in links and checkout: one honest user needs 1-2
const rateLimitMap = new Map()    // IP -> [timestamp, timestamp, ...]
let likeIndexesReady = false     // feedback_likes unique index, created once per instance

function isRateLimited(ip, max = RATE_LIMIT_MAX) {
  const now = Date.now()
  let timestamps = rateLimitMap.get(ip)
  if (!timestamps) {
    timestamps = []
    rateLimitMap.set(ip, timestamps)
  }
  // Prune old entries
  while (timestamps.length && timestamps[0] < now - RATE_LIMIT_WINDOW) timestamps.shift()
  if (timestamps.length >= max) return true
  timestamps.push(now)
  return false
}

// Pro entitlement has two sources since task 540. A paid subscription on the
// signed-in account is the real one, resolved against Mongo in
// accounts.resolveEntitlement. PRO_ACCESS_KEYS survives as the owner's comp
// override, because keys already handed out must keep working. The rate
// limiter reads both through accounts.proForRateLimit, which caches the
// subscription per session so it is not a database round trip on every
// upstream call.
function isProKey(request) {
  return accounts.hasCompKey(request)
}

const ADVANCED_FILTERS = ['county', 'caen', 'minTurnover', 'maxTurnover', 'minEmployees', 'maxEmployees']
const FREE_ADVANCED_ROWS = 25
// A CUI has at most 10 digits; 11 or more is a sole trader's CNP.
const RAW_CNP = /^\d{11,}$/

// Cleanup stale IPs every 5 minutes to prevent memory leak
setInterval(() => {
  const now = Date.now()
  for (const [ip, timestamps] of rateLimitMap) {
    while (timestamps.length && timestamps[0] < now - RATE_LIMIT_WINDOW) timestamps.shift()
    if (!timestamps.length) rateLimitMap.delete(ip)
  }
}, 300_000)

// ═══════════════════════════════════════
// Circuit Breaker for upstream (demoanaf.ro)
// ═══════════════════════════════════════
const circuit = {
  failures: 0,
  lastFailure: 0,
  open: false,
  THRESHOLD: 10,     // open after 10 consecutive failures
  COOLDOWN: 60_000,  // stay open for 60 seconds
}

function circuitCheck() {
  if (!circuit.open) return true
  if (Date.now() - circuit.lastFailure > circuit.COOLDOWN) {
    // Half-open: allow one request through
    circuit.open = false
    circuit.failures = 0
    return true
  }
  return false // circuit is open, reject
}

function circuitRecordSuccess() {
  circuit.failures = 0
  circuit.open = false
}

function circuitRecordFailure() {
  circuit.failures++
  circuit.lastFailure = Date.now()
  if (circuit.failures >= circuit.THRESHOLD) circuit.open = true
}

// The site is reached only through the Cloudflare tunnel (Next listens on
// 127.0.0.1), and Cloudflare sets cf-connecting-ip itself. The first
// x-forwarded-for entry is whatever the client sent, so keying on it let a
// caller pick a new IP per request and skip the limit; Cloudflare appends the
// real one last.
function getClientIp(request) {
  return request.headers.get('cf-connecting-ip')
    || request.headers.get('x-forwarded-for')?.split(',').pop()?.trim()
    || request.headers.get('x-real-ip')
    || 'unknown'
}


// Cached JSON response — uses Vercel Edge Cache via s-maxage
function cachedJson(data, { status = 200, sMaxAge = 300, staleWhileRevalidate = 600 } = {}) {
  const res = NextResponse.json(data, { status })
  res.headers.set(
    'Cache-Control',
    `public, s-maxage=${sMaxAge}, stale-while-revalidate=${staleWhileRevalidate}`
  )
  return cors(res)
}

export async function OPTIONS() {
  return cors(new NextResponse(null, { status: 200 }))
}

// ═══════════════════════════════════════
// Stripe webhook: the only writer of entitlement
// ═══════════════════════════════════════

// Writes the subscription status onto the account behind a Stripe customer.
// The ordering guard matters because Stripe does not guarantee delivery order:
// a stale `updated` arriving after `deleted` would otherwise resurrect a
// cancelled subscription.
async function applySubscriptionStatus(db, event, subscription) {
  const customerId = billing.idOf(subscription.customer)
  const userId = (subscription.metadata && subscription.metadata.userId) || null
  const users = db.collection('users')

  // The customer id is the durable link, but Stripe does not guarantee that
  // checkout.session.completed lands before customer.subscription.created, so
  // the tag checkout stamped on the subscription is the fallback. Without it,
  // an overtaking event would be dropped and the buyer would never get Pro.
  let account = customerId ? await users.findOne({ stripeCustomerId: customerId }) : null
  if (!account && userId) account = await users.findOne({ id: userId })
  if (!account) {
    console.error('Subscription event matches no account:', subscription.id, customerId, userId)
    return { applied: false, reason: 'unknown-account' }
  }
  const selector = { id: account.id }

  const status = billing.statusForEvent(event.type, subscription)
  const entitled = billing.isEntitled(status)
  const set = {
    subscriptionId: subscription.id,
    subscriptionStatus: status,
    entitled,
    plan: entitled ? 'pro' : 'free',
    currentPeriodEnd: billing.periodEndOf(subscription),
    cancelAt: billing.cancelAtOf(subscription),
    statusEventAt: event.created,
    statusUpdatedAt: new Date(),
    ...(customerId ? { stripeCustomerId: customerId } : {}),
  }
  // Money is flowing again, so the failed-payment banner comes down. past_due
  // is entitled but still failing, so it keeps its marker.
  if (entitled && status !== 'past_due') set.paymentFailedAt = null

  const res = await db.collection('users').updateOne(
    {
      ...selector,
      $or: [{ statusEventAt: { $exists: false } }, { statusEventAt: { $lte: event.created } }],
    },
    { $set: set }
  )
  if (!res.matchedCount) {
    // The account exists, so the only way to miss here is the ordering guard:
    // the row already carries a newer event than this one.
    console.log('Ignoring out-of-order subscription event', event.id, 'for', account.id)
    return { applied: false, reason: 'stale-event' }
  }
  return { applied: true, status, entitled }
}

async function handleStripeWebhook(request) {
  const whsec = process.env.STRIPE_WEBHOOK_SECRET
  const stripe = billing.getStripe()
  if (!whsec || !stripe || !process.env.MONGO_URL) {
    // 503 makes Stripe retry, so events queue until the env is fixed instead
    // of being lost.
    return NextResponse.json({ error: 'Webhook not configured' }, { status: 503 })
  }

  const rawBody = await request.text()
  let event
  try {
    event = stripe.webhooks.constructEvent(rawBody, request.headers.get('stripe-signature'), whsec)
  } catch (err) {
    console.error('Webhook signature verification failed:', err.message)
    return NextResponse.json({ error: 'Invalid signature' }, { status: 400 })
  }

  // The dashboard's "send test event" button delivers livemode:false payloads
  // even to live endpoints; a mode mismatch must never grant a subscription.
  if (event.livemode !== billing.isLiveKey()) {
    console.log('Ignoring mode-mismatched event', event.id, 'livemode:', event.livemode)
    return NextResponse.json({ received: true, ignoredMode: true })
  }

  const db = await connectToMongo()

  // Idempotency on the EVENT id, never the session id: one checkout session
  // legitimately produces several events. Insert first, and a duplicate key
  // means this exact event was already applied.
  const events = db.collection('billingEvents')
  await events.createIndex({ eventId: 1 }, { unique: true }).catch(() => {})
  try {
    await events.insertOne({ eventId: event.id, type: event.type, receivedAt: new Date() })
  } catch (err) {
    if (err && err.code === 11000) {
      return NextResponse.json({ received: true, deduped: true })
    }
    throw err
  }

  const PAID_EVENTS = ['checkout.session.completed', 'checkout.session.async_payment_succeeded']
  const SUBSCRIPTION_EVENTS = [
    'customer.subscription.created',
    'customer.subscription.updated',
    'customer.subscription.deleted',
  ]

  if (PAID_EVENTS.includes(event.type)) {
    const session = event.data.object
    // The Stripe account is shared with freeapp, avocatul, mydearfriend and
    // portrait.codes, and Stripe delivers checkout.session.* to every endpoint
    // subscribed account-wide. Allow-list only, never "untagged is ours".
    const product = (session.metadata && session.metadata.product) || null
    if (!billing.isProProduct(product)) {
      return NextResponse.json({ received: true, notPaianjenul: true })
    }
    // Delayed payment methods emit `completed` with payment_status unpaid,
    // then `async_payment_succeeded` once the money arrives. A 100% promotion
    // code completes with no_payment_required, which is a real paid session.
    const SETTLED = ['paid', 'no_payment_required']
    if (event.type === 'checkout.session.completed' && !SETTLED.includes(session.payment_status)) {
      return NextResponse.json({ received: true, awaitingPayment: true })
    }
    // Identity only. The status itself is written by
    // customer.subscription.created, which is the event that carries one.
    const userId = (session.metadata && session.metadata.userId) || session.client_reference_id
    const customerId = billing.idOf(session.customer)
    if (userId && customerId) {
      await db.collection('users').updateOne(
        { id: userId },
        {
          $set: {
            stripeCustomerId: customerId,
            ...(billing.idOf(session.subscription) ? { subscriptionId: billing.idOf(session.subscription) } : {}),
          },
        }
      )
    }
    return NextResponse.json({ received: true, linked: !!(userId && customerId) })
  }

  if (SUBSCRIPTION_EVENTS.includes(event.type)) {
    const subscription = event.data.object
    const product = billing.resolveSubscriptionProduct(subscription)
    if (!billing.isProProduct(product)) {
      return NextResponse.json({ received: true, notPaianjenul: true })
    }
    const result = await applySubscriptionStatus(db, event, subscription)
    return NextResponse.json({ received: true, ...result })
  }

  if (event.type === 'invoice.payment_failed') {
    const invoice = event.data.object
    const product = billing.resolveInvoiceProduct(invoice)
    if (!billing.isProProduct(product)) {
      return NextResponse.json({ received: true, notPaianjenul: true })
    }
    const customerId = billing.idOf(invoice.customer)
    if (!customerId) return NextResponse.json({ received: true, noCustomer: true })

    const users = db.collection('users')
    const user = await users.findOne({ stripeCustomerId: customerId })
    if (!user) return NextResponse.json({ received: true, unknownCustomer: true })

    // Stripe retries a failed charge several times and each attempt emits its
    // own payment_failed. The house KISS rule allows ONE email per dunning
    // cycle, so the marker is set on the first failure and cleared only when
    // the subscription goes healthy again.
    const alreadyNotified = !!user.paymentFailedAt
    await users.updateOne(
      { id: user.id },
      {
        $set: {
          lastInvoiceId: invoice.id,
          paymentFailedAttempts: invoice.attempt_count || 0,
          ...(alreadyNotified ? {} : { paymentFailedAt: new Date() }),
        },
      }
    )
    // Status is deliberately not written here: the customer.subscription.updated
    // that follows carries the authoritative one (past_due, then unpaid).
    if (!alreadyNotified) {
      const to = (invoice.customer_email || user.email || '').trim().toLowerCase()
      if (to) {
        await mail.sendEmail(to, {
          subject: 'Plata abonamentului Paianjenul nu a reușit',
          html: `<p>Plata abonamentului tău nu a reușit. Actualizează cardul ca să nu pierzi accesul Pro.</p>` +
            (invoice.hosted_invoice_url ? `<p><a href="${mail.esc(invoice.hosted_invoice_url)}">Plătește acum</a></p>` : ''),
          text: 'Plata abonamentului tău Paianjenul nu a reușit. Actualizează cardul ca să nu pierzi accesul Pro.' +
            (invoice.hosted_invoice_url ? `\n${invoice.hosted_invoice_url}` : ''),
        })
      }
    }
    return NextResponse.json({ received: true, paymentFailed: true })
  }

  return NextResponse.json({ received: true })
}

const BOT_UA = /bot|crawl|spider|slurp|headless|lighthouse|playwright|puppeteer|preview/i

// People, not tabs: every tab has its own sessionId, but one browser shares
// one vid, so three tabs count once (as Umami counts them).
async function liveCount(db) {
  const rows = await db.collection('live_sessions').aggregate([
    { $match: { lastSeen: { $gte: new Date(Date.now() - 2 * 60 * 1000) } } },
    { $group: { _id: { $ifNull: ['$vid', '$sessionId'] } } },
    { $count: 'n' },
  ]).toArray()
  return rows[0]?.n || 0
}

async function handler(request, { params }) {
  const { path = [] } = params
  const route = `/${path.join('/')}`
  const method = request.method

  // ═══ BOT BLOCKER (runs before anything else - minimal cost) ═══
  const ua = (request.headers.get('user-agent') || '').toLowerCase()
  const blockedAgents = ['aiohttp', 'python-requests', 'scrapy', 'httpx', 'go-http-client', 'curl/', 'wget/']
  if ((path[0] === 'anaf' || path[0] === 'vies') && blockedAgents.some(b => ua.includes(b))) {
    return new NextResponse(null, { status: 403 })
  }

  try {
    // ═══ RATE LIMIT (upstream-backed endpoints) + CIRCUIT BREAKER (anaf only) ═══
    // The circuit tracks the ANAF upstream alone, so a VIES outage must not
    // trip it and a tripped ANAF circuit must not close the VIES door.
    if (path[0] === 'anaf' || path[0] === 'vies' || path[0] === 'pro' || path[0] === 'sanctions') {
      const clientIp = getClientIp(request)
      const limit = (await accounts.proForRateLimit(request, connectToMongo)) ? RATE_LIMIT_MAX_PRO : RATE_LIMIT_MAX
      if (isRateLimited(clientIp, limit)) {
        console.warn(`Rate limited: ${clientIp} on ${route}`)
        return cors(NextResponse.json(
          { error: 'Prea multe cereri. Incercati din nou in cateva secunde.' },
          { status: 429, headers: { 'Retry-After': '60' } }
        ))
      }
    }

    // Sign-in links and the feedback confirmation are email-bombing levers,
    // so they get their own much tighter bucket. The Stripe webhook is deliberately outside it: throttling
    // a retry storm would drop entitlement events we actually want.
    if (path[0] === 'auth' || (path[0] === 'feedback' && path[1] !== 'action') || (path[0] === 'billing' && path[1] !== 'webhook')
      || (path[0] === 'oauth' && path[1] === 'email-code')) {
      const clientIp = getClientIp(request)
      if (isRateLimited(`auth:${clientIp}`, RATE_LIMIT_MAX_AUTH)) {
        console.warn(`Rate limited (auth): ${clientIp} on ${route}`)
        return cors(NextResponse.json(
          { error: 'Prea multe cereri. Incercati din nou in cateva secunde.' },
          { status: 429, headers: { 'Retry-After': '60' } }
        ))
      }
    }

    // ═══ PRO VERIFY ═══
    // GET /api/pro/verify: is this request entitled to Pro? The whole
    // investigate canvas reads its gating through here, so pointing it at the
    // account is what makes the subscription real without touching that file.
    // Anonymous callers never reach Mongo: no cookie, no lookup.
    if (path[0] === 'pro' && path[1] === 'verify' && method === 'GET') {
      let pro = isProKey(request)
      if (!pro && accounts.readSessionCookie(request)) {
        const db = await connectToMongo()
        pro = (await accounts.resolveEntitlement(db, request)).pro
      }
      const res = NextResponse.json({ success: true, data: { pro } })
      res.headers.set('Cache-Control', 'no-store')
      return cors(res)
    }
    if (path[0] === 'anaf' && !circuitCheck()) {
      return cors(NextResponse.json(
        { error: 'Serviciul extern este temporar indisponibil. Incercati mai tarziu.' },
        { status: 503, headers: { 'Retry-After': '60' } }
      ))
    }

    // ═══ ANAF BATCH ENDPOINT ═══
    // POST /api/anaf/company/batch  body: { cuis: [123, 456, ...] } (max 100)
    if (path[0] === 'anaf' && path[1] === 'company' && path[2] === 'batch' && method === 'POST') {
      const body = await request.json()
      const cuis = (body.cuis || []).filter(c => !RAW_CNP.test(String(c)))
      if (!cuis.length || cuis.length > 100) {
        return cors(NextResponse.json({ error: 'Provide 1-100 CUIs' }, { status: 400 }))
      }

      let res, data
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          res = await fetch(`${ANAF_BASE}/company/batch`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Accept': 'application/json', ...anafAuthHeaders() },
            body: JSON.stringify({ cuis })
          })
          if (!res.ok) {
            console.error(`ANAF batch ${res.status} (attempt ${attempt + 1})`)
            circuitRecordFailure()
            if (attempt === 1) return cors(NextResponse.json({ error: `Upstream returned ${res.status}` }, { status: 502 }))
            await new Promise(r => setTimeout(r, 1500))
            continue
          }
          data = countyOnlyAnswer(await res.json())
          circuitRecordSuccess()
          break
        } catch (e) {
          console.error(`ANAF batch error (attempt ${attempt + 1}):`, e.message)
          circuitRecordFailure()
          if (attempt === 1) return cors(NextResponse.json({ error: `Upstream API error: ${e.message}` }, { status: 502 }))
          await new Promise(r => setTimeout(r, 1500))
        }
      }

      if (nameLock.carriesNames(data) && !(await proGate.seesNames(request))) data = nameLock.lockAnswer(data)
      return cors(NextResponse.json(data, { status: 200 }))
    }

    // ═══ PERSON FIRMS BY KEY ═══
    // GET /api/anaf/person-firms?cui=&key=: the firms of one administrator of
    // `cui`, for a board that shows them locked. Their name is read from the
    // firm here, used for the search, and taken out of the answer, so expand
    // and the deep scan work without Pro and never learn who the person is.
    if (path[0] === 'anaf' && path[1] === 'person-firms' && method === 'GET') {
      const url = new URL(request.url)
      const cui = url.searchParams.get('cui') || ''
      const key = url.searchParams.get('key') || ''
      const answer = (body, status = 200) => {
        const out = NextResponse.json(body, { status })
        out.headers.set('Cache-Control', 'private, no-store')
        return cors(out)
      }
      if (!nameLock.CUI.test(cui) || !nameLock.PERSON_KEY.test(key)) {
        return answer({ success: false, error: 'cui and key required' }, 400)
      }
      const read = async (target) => {
        const res = await fetch(target, { headers: { 'Accept': 'application/json', ...anafAuthHeaders() } })
        if (res.status === 404) return null
        if (!res.ok) throw new Error(`Upstream returned ${res.status}`)
        return res.json()
      }
      try {
        const admin = nameLock.adminByKey((await read(`${ANAF_BASE}/company/${cui}`))?.data, key)
        const people = admin && await read(`${ANAF_BASE}/search/people?q=${encodeURIComponent(admin.name)}&limit=100`)
        circuitRecordSuccess()
        return answer({ success: true, data: countyOnlyAnswer(nameLock.keyRecords(people?.data, key)) })
      } catch (e) {
        console.error(`ANAF person-firms error: ${cui}`, e.message)
        circuitRecordFailure()
        return answer({ success: false, error: e.message }, 502)
      }
    }

    // ═══ ANAF API PROXY ═══
    if (path[0] === 'anaf') {
      const url = new URL(request.url)
      // A raw CNP is never a lookup key from the public site: the API sends
      // sole traders as a PF token. Accepting the number would turn search and
      // the company card into a CNP-to-name lookup.
      const cnpParam = ['q', 'cui'].some(k => RAW_CNP.test((url.searchParams.get(k) || '').replace(/^ro/i, '').replace(/\s+/g, '')))
      if (cnpParam || path.slice(2).some(p => RAW_CNP.test(p))) {
        return cors(path[1] === 'search'
          ? NextResponse.json({ success: true, data: [] })
          : NextResponse.json({ success: false, error: 'not found' }, { status: 404 }))
      }
      const upstream = proGate.upstreamPath(ANAF_BASE, path.slice(1))
      const proPath = proGate.proUpstream(upstream)
      const isProPath = proPath !== null
      if (isProPath) {
        const refused = await proGate.requirePro(request, { ...proPath, message: 'Această informație este inclusă în Pro.' })
        if (refused) return cors(refused)
      }
      // Advanced search is Pro (owner, 2026-10-02). Without Pro only the first
      // page of the national ranking answers, so /explore still shows what the
      // tool does; every filter and every further page needs the plan.
      const isAdvanced = upstream === 'search/advanced'
      if (isAdvanced && !(await proGate.hasPro(request))) {
        const filtered = ADVANCED_FILTERS.some(k => url.searchParams.get(k))
        if (filtered || Number(url.searchParams.get('offset') || 0) > 0) {
          const res = NextResponse.json(
            { success: false, error: 'Filtrele avansate sunt disponibile în Pro.', pro: true },
            { status: 402 }
          )
          res.headers.set('Cache-Control', 'no-store')
          return cors(res)
        }
        url.searchParams.set('limit', String(Math.max(1, Math.min(Number(url.searchParams.get('limit')) || FREE_ADVANCED_ROWS, FREE_ADVANCED_ROWS))))
      }
      // Full names are Pro (name-lock.js): person search is refused without
      // the plan, and a firm's administrators are locked below.
      const peopleSearch = !isProPath && nameLock.PEOPLE_SEARCH.test(upstream)
      if (peopleSearch && !(await proGate.seesNames(request))) {
        const res = NextResponse.json(
          { success: false, error: 'Căutarea după numele unei persoane este inclusă în Pro.', code: 'pro_required', pro: true },
          { status: 402 }
        )
        res.headers.set('Cache-Control', 'no-store')
        return cors(res)
      }
      const qs = url.searchParams.toString()

      // Special handling for /search/people endpoint (direct path, not /api/anaf/)
      let target
      if (path[1] === 'search' && path[2] === 'people') {
        target = `${ANAF_BASE}/search/people${qs ? '?' + qs : ''}`
      } else if (path[1] === 'persoane') {
        // Redirect old endpoint to new one
        target = `${ANAF_BASE}/search/people${qs ? '?' + qs : ''}`
      } else {
        const anafPath = path.slice(1).join('/')
        target = `${ANAF_BASE}/${anafPath}${qs ? '?' + qs : ''}`
      }

      let fetchOptions = {
        method: method,
        headers: { 'Accept': 'application/json', ...anafAuthHeaders() }
      }

      if (method === 'POST') {
        const body = await request.json()
        fetchOptions.headers['Content-Type'] = 'application/json'
        fetchOptions.body = JSON.stringify(body)
      }

      let res, data
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          res = await fetch(target, fetchOptions)
          // "No such firm" (unknown, hidden on request, past its D8 period) is
          // an answer: retrying it or counting it toward the circuit would let
          // a few such lookups shut the proxy for everyone.
          if (res.status === 404) {
            circuitRecordSuccess()
            return cors(NextResponse.json({ success: false, error: 'not found' }, { status: 404 }))
          }
          if (!res.ok) {
            const text = await res.text().catch(() => '')
            console.error(`ANAF upstream ${res.status} (attempt ${attempt + 1}): ${target}`, text.slice(0, 200))
            circuitRecordFailure()
            if (attempt === 1) {
              return cors(NextResponse.json({ error: `Upstream returned ${res.status}` }, { status: 502 }))
            }
            await new Promise(r => setTimeout(r, 1500))
            continue
          }
          data = countyOnlyAnswer(await res.json())
          circuitRecordSuccess()
          break
        } catch (e) {
          console.error(`ANAF proxy error (attempt ${attempt + 1}): ${target}`, e.message)
          circuitRecordFailure()
          if (attempt === 1) {
            return cors(NextResponse.json({ error: `Upstream API error: ${e.message}` }, { status: 502 }))
          }
          await new Promise(r => setTimeout(r, 1500))
        }
      }

      if (!isProPath && nameLock.carriesNames(data) && !(await proGate.seesNames(request))) {
        data = nameLock.lockAnswer(data)
      }

      // Only cache successful GET requests
      // A shared CDN copy would hand a Pro answer to the next free caller of
      // the same URL, so the gated route is never cached publicly. Full names
      // are such an answer, in person search and in an unlocked firm.
      if (isAdvanced || isProPath || peopleSearch || nameLock.carriesNames(data)) {
        const out = NextResponse.json(data, { status: res.status })
        out.headers.set('Cache-Control', 'private, no-store')
        return cors(out)
      }

      if (method === 'GET' && res.status === 200) {
        const isBalance = path[1] === 'company' && path[3] === 'balance'
        const isFinancials = path[1] === 'company' && path[3] === 'financials'
        const isCompany = path[1] === 'company' && path.length === 3
        const isCourts = path[1] === 'company' && path[3] === 'courts'
        // The data server is still reading a big firm's cases: the box asks
        // again in seconds, so a cached "pending" would freeze it. Feature
        // switches, and the answer of a switched-off feature, must also
        // change the moment the owner flips one. The risk answer reads ANAF
        // and the courts live on every run, so it is never cached either.
        const isRisk = path[1] === 'company' && path[3] === 'risk'
        if (path[1] === 'flags' || data?.disabled || isRisk || (isCourts && data?.data?.status !== 'ok')) {
          const out = NextResponse.json(data, { status: res.status })
          out.headers.set('Cache-Control', 'no-store')
          return cors(out)
        }
        const isPeopleSearch = path[1] === 'search' && path[2] === 'people'
        const isSearch = path[1] === 'search'

        // Match demoanaf.ro upstream cache TTLs
        const ttl = (isBalance || isFinancials) ? 604800   // 7 days — upstream caches 7 days
                  : isCourts                     ? 21600    // 6h: upstream re-asks the portal weekly
                  : isCompany                    ? 86400    // 24h   — upstream caches 24h
                  : isPeopleSearch               ? 86400    // 24h   — person associations change rarely
                  : isSearch                     ? 900      // 15m   — company search results
                  :                                86400    // 24h   — default

        return cachedJson(data, { status: res.status, sMaxAge: ttl, staleWhileRevalidate: ttl * 2 })
      }

      return cors(NextResponse.json(data, { status: res.status }))
    }

    // ═══ VIES VAT VALIDATION (European Commission, keyless) ═══
    // GET /api/vies/{cui} -> {success, data:{cui, isValid, name, address, checkedAt}}
    // ec.europa.eu sends no Access-Control-Allow-Origin, so the card cannot
    // call it from the browser; it calls this instead. The live check is a
    // Pro line, so the answer is never cached where a free caller could read it.
    if (path[0] === 'vies' && path[1] && method === 'GET') {
      const cui = path[1].replace(/^ro/i, '')
      if (!/^\d{2,10}$/.test(cui)) {
        return cors(NextResponse.json({ success: false, error: 'CUI invalid' }, { status: 400 }))
      }
      const refused = await proGate.requirePro(request, { message: 'Verificarea live în VIES este inclusă în Pro.' })
      if (refused) return cors(refused)
      try {
        const out = NextResponse.json({ success: true, data: await viesCheck(cui) })
        out.headers.set('Cache-Control', 'private, max-age=21600')
        return cors(out)
      } catch (e) {
        console.error(`VIES check failed for ${cui}:`, e.message)
        return cors(NextResponse.json(
          { success: false, error: 'VIES temporar indisponibil' }, { status: 502 }
        ))
      }
    }

    // ═══ SANCTIONS SCREENING ═══
    // GET /api/sanctions/search?q={name}&limit= -> {success, data:{matches, builtAt, lists}}
    // Our own index of the EU, UN and OFAC consolidated lists on the data
    // server (paianjenul-api/sanctions.py). Replaced OpenSanctions on
    // 2026-10-05, whose key had started answering "Invalid API key" while the
    // card showed that as "no sanctions". An outage is a 502 here, never an
    // empty match list.
    if (path[0] === 'sanctions' && path[1] === 'search' && method === 'GET') {
      const url = new URL(request.url)
      const q = (url.searchParams.get('q') || '').trim().slice(0, 200)
      const limit = Math.max(1, Math.min(Number(url.searchParams.get('limit')) || 5, 20))
      if (!q) return cors(NextResponse.json({ success: false, error: 'Query parameter required' }, { status: 400 }))
      try {
        const data = await companyApi(`sanctions/search?q=${encodeURIComponent(q)}&limit=${limit}`)
        if (!data) throw new Error('no data')
        return cachedJson({ success: true, data }, { sMaxAge: 3600, staleWhileRevalidate: 7200 })
      } catch (e) {
        console.error('sanctions search failed:', e.message)
        return cors(NextResponse.json({ success: false, error: 'Verificarea sancțiunilor nu răspunde acum' }, { status: 502 }))
      }
    }

    // ═══ ROOT ═══
    if (route === '/' && method === 'GET') {
      return cors(NextResponse.json({ message: 'Firul Detectiv API v1.0', status: 'running' }))
    }

    // ═══ LIVE VISITORS ═══
    if (path[0] === 'live' && path[1] === 'heartbeat' && method === 'POST') {
      const body = await request.json()
      const sessionId = body.sessionId
      if (!sessionId) return cors(NextResponse.json({ error: 'sessionId required' }, { status: 400 }))

      const db = await connectToMongo()
      const col = db.collection('live_sessions')

      // Crawlers that run JS (Googlebot renders pages) and headless test
      // browsers are not visitors: they read the count but never add to it,
      // the live pill, totalVisits or visitors (2026-10-08: test runs showed
      // 15 live while Umami saw 1).
      const ua = request.headers.get('user-agent') || ''
      if (BOT_UA.test(ua)) return cors(NextResponse.json({ success: true, liveCount: await liveCount(db) }))

      // Ensure TTL index exists (runs once, then noop)
      await col.createIndex({ lastSeen: 1 }, { expireAfterSeconds: 120 }).catch(() => {})

      const result = await col.updateOne(
        { sessionId },
        { $set: { lastSeen: new Date(), vid: typeof body.vid === 'string' ? body.vid.slice(0, 64) : null }, $setOnInsert: { sessionId, createdAt: new Date() } },
        { upsert: true }
      )

      // If this is a new session (upserted), increment total visits counter
      if (result.upsertedCount > 0) {
        await db.collection('stats').updateOne(
          { _id: 'global' },
          { $inc: { totalVisits: 1 } },
          { upsert: true }
        )
      }

      // Persistent anonymous visitor id (localStorage on the client) feeds
      // new-vs-returning in /admin/stats. Soft: a visitors write failure must
      // not break the live counter this endpoint exists for.
      const vid = typeof body.vid === 'string' ? body.vid.slice(0, 64) : null
      if (vid) {
        await db.collection('visitors').updateOne(
          { vid },
          {
            $set: { lastSeen: new Date() },
            $setOnInsert: { vid, firstSeen: new Date() },
            ...(result.upsertedCount > 0 ? { $inc: { sessions: 1 } } : {}),
          },
          { upsert: true }
        ).catch(() => {})
      }

      return cors(NextResponse.json({ success: true, liveCount: await liveCount(db) }))
    }

    if (path[0] === 'live' && path[1] === 'count' && method === 'GET') {
      const db = await connectToMongo()
      return cors(NextResponse.json({ liveCount: await liveCount(db) }))
    }

    // Total visits counter (for hero page)
    if (path[0] === 'live' && path[1] === 'stats' && method === 'GET') {
      const db = await connectToMongo()
      const stats = await db.collection('stats').findOne({ _id: 'global' })
      return cors(NextResponse.json({ totalVisits: stats?.totalVisits || 0 }))
    }

    // ═══ USAGE TRACKING (first-party, anonymous) ═══
    // Client-side beacon rather than proxy-side logging: company responses
    // are edge-cached (s-maxage), so a cached hit never reaches this function
    // and proxy-side counts would silently undercount. No IPs are stored.
    // Fail-soft by design: analytics must never break the product.
    if (path[0] === 'track' && method === 'POST') {
      try {
        const body = await request.json()
        const type = body.type
        if (type === 'company_view' || type === 'search' || type === 'search_advanced' || type === 'ui') {
          const clip = (v, n) => (v == null || v === '' ? null : String(v).slice(0, n))
          const ev = { type, ts: new Date(), vid: clip(body.vid, 64) }
          if (type === 'company_view') {
            ev.cui = clip(body.cui, 16)
            ev.name = clip(body.name, 160)
            ev.county = clip(body.county, 64)
            ev.locality = clip(body.locality, 96)
            ev.caen = clip(body.caen, 8)
          } else if (type === 'search') {
            ev.q = clip(body.q, 120)
            ev.mode = clip(body.mode, 16)
          } else if (type === 'search_advanced') {
            ev.county = clip(body.county, 64)
            ev.caen = clip(body.caen, 8)
            ev.year = clip(body.year, 8)
            ev.sort = clip(body.sort, 24)
            ev.minTurnover = clip(body.minTurnover, 16)
            ev.maxTurnover = clip(body.maxTurnover, 16)
            ev.minEmployees = clip(body.minEmployees, 12)
            ev.maxEmployees = clip(body.maxEmployees, 12)
          } else {
            ev.section = clip(body.section, 40)
          }
          const db = await connectToMongo()
          await db.collection('search_events').insertOne(ev)
        }
      } catch (e) {
        console.error('track failed (soft):', e.message)
      }
      return cors(NextResponse.json({ success: true }))
    }

    // ═══ OWNER-ONLY ANALYTICS ═══
    // Answers 404 unless ADMIN_STATS_KEY is set in the environment AND the
    // X-Admin-Key header matches. The key lives only in the server env, never
    // in the repo, and no longer in a URL, where access logs and browser
    // history kept it.
    if (path[0] === 'admin' && path[1] === 'stats' && method === 'GET') {
      const sp = new URL(request.url).searchParams
      if (!admin.isAdmin(request)) {
        return new NextResponse(null, { status: 404 })
      }
      // range=live (last hour, per-minute), range=today (since local midnight,
      // per-hour), or a day count (7/30/90/365, per-day) — legacy ?days= still
      // works since callers only ever sent a bare number.
      const rangeParam = sp.get('range') || sp.get('days') || '30'
      let since, days, bucketFormat
      if (rangeParam === 'live') {
        since = new Date(Date.now() - 60 * 60000)
        days = 0
        bucketFormat = '%H:%M'
      } else if (rangeParam === 'today') {
        since = bucharestMidnight()
        days = 0
        bucketFormat = '%H:00'
      } else {
        days = Math.min(365, Math.max(1, parseInt(rangeParam, 10) || 30))
        since = new Date(Date.now() - days * 86400000)
        bucketFormat = '%Y-%m-%d'
      }
      const db = await connectToMongo()
      const events = db.collection('search_events')
      const topField = (field) => events.aggregate([
        { $match: { type: 'company_view', ts: { $gte: since }, [field]: { $nin: [null, ''] } } },
        { $group: { _id: `$${field}`, n: { $sum: 1 } } },
        { $sort: { n: -1 } }, { $limit: 20 },
      ]).toArray()
      // Aggregates over the OTHER event types: what people search FOR
      // (advanced filters), what they click, and volume per day.
      const topByType = (evType, field) => events.aggregate([
        { $match: { type: evType, ts: { $gte: since }, [field]: { $nin: [null, ''] } } },
        { $group: { _id: `$${field}`, n: { $sum: 1 } } },
        { $sort: { n: -1 } }, { $limit: 20 },
      ]).toArray()
      const [counties, localities, caen, companies, searches, totalEvents, visitorsNew, visitorsReturning, subsBySource, searchesByMode, searchedCounties, searchedCaen, sectionClicks, daily] = await Promise.all([
        topField('county'),
        topField('locality'),
        topField('caen'),
        events.aggregate([
          { $match: { type: 'company_view', ts: { $gte: since }, cui: { $nin: [null, ''] } } },
          { $group: { _id: '$cui', name: { $last: '$name' }, n: { $sum: 1 } } },
          { $sort: { n: -1 } }, { $limit: 20 },
        ]).toArray(),
        events.aggregate([
          { $match: { type: 'search', ts: { $gte: since }, q: { $nin: [null, ''] } } },
          { $group: { _id: { $toLower: '$q' }, n: { $sum: 1 } } },
          { $sort: { n: -1 } }, { $limit: 30 },
        ]).toArray(),
        events.countDocuments({ ts: { $gte: since } }),
        db.collection('visitors').countDocuments({ firstSeen: { $gte: since } }),
        db.collection('visitors').countDocuments({ lastSeen: { $gte: since }, firstSeen: { $lt: since } }),
        db.collection('subscribers').aggregate([
          { $group: { _id: '$source', n: { $sum: 1 } } }, { $sort: { n: -1 } },
        ]).toArray(),
        events.aggregate([
          { $match: { type: 'search', ts: { $gte: since } } },
          { $group: { _id: { $ifNull: ['$mode', 'company'] }, n: { $sum: 1 } } },
          { $sort: { n: -1 } },
        ]).toArray(),
        topByType('search_advanced', 'county'),
        topByType('search_advanced', 'caen'),
        topByType('ui', 'section'),
        events.aggregate([
          { $match: { ts: { $gte: since } } },
          { $group: { _id: { $dateToString: { format: bucketFormat, date: '$ts', timezone: 'Europe/Bucharest' } }, n: { $sum: 1 } } },
          { $sort: { _id: 1 } },
        ]).toArray(),
      ])
      return cors(NextResponse.json({
        range: rangeParam,
        days,
        since,
        events: totalEvents,
        visitors: { new: visitorsNew, returning: visitorsReturning },
        topCounties: counties,
        topLocalities: localities,
        topCaen: caen,
        topCompanies: companies,
        topSearches: searches,
        subscribersBySource: subsBySource,
        searchesByMode,
        topSearchedCounties: searchedCounties,
        topSearchedCaen: searchedCaen,
        sectionClicks,
        eventsPerDay: daily,
      }))
    }

    // ═══ CORPUS SIZE (landing page stats) ═══
    // The index count lives on the upstream's /health, one level above the
    // /api prefix ANAF_BASE points at, and needs no key. The landing page
    // renders its own measured constant until this answers, so a failure
    // here degrades to a stale-but-true number rather than a zero.
    if (path[0] === 'corpus' && method === 'GET') {
      const healthUrl = `${ANAF_BASE.replace(/\/api\/?$/, '')}/health`
      try {
        const res = await fetch(healthUrl, { headers: { 'Accept': 'application/json' } })
        if (!res.ok) throw new Error(`upstream ${res.status}`)
        const health = await res.json()
        if (!health?.firms) throw new Error('no firm count in health payload')
        return cachedJson({ success: true, firms: health.firms }, { sMaxAge: 21600, staleWhileRevalidate: 86400 })
      } catch (e) {
        console.error('corpus stats unavailable:', e.message)
        return cors(NextResponse.json({ success: false, error: 'Corpus stats unavailable' }, { status: 502 }))
      }
    }

    const db = await connectToMongo()

    // ═══ INVESTIGATIONS CRUD ═══
    // Owned by the signed-in account. Rows saved before accounts existed have
    // no ownerId: only the operator reads them by id (lib/server/investigations),
    // they are listed for nobody and nobody can change or delete them.
    if (route === '/investigations' || route.startsWith('/investigations/')) {
      const owner = await accounts.currentUser(db, request)
      const invMatch = route.match(/^\/investigations\/([^\/]+)$/)
      const editable = body => ({
        ...(typeof body.name === 'string' ? { name: body.name.slice(0, 200) } : {}),
        ...(Array.isArray(body.nodes) ? { nodes: body.nodes } : {}),
        ...(Array.isArray(body.edges) ? { edges: body.edges } : {}),
      })

      if (route === '/investigations' && method === 'POST') {
        if (!owner) return cors(NextResponse.json({ error: 'Autentificare necesară' }, { status: 401 }))
        const inv = {
          id: uuidv4(),
          name: 'Investigatie noua',
          nodes: [],
          edges: [],
          ...editable(await request.json()),
          ownerId: owner.id,
          createdAt: new Date(),
          updatedAt: new Date()
        }
        await db.collection('investigations').insertOne(inv)
        const { _id, ownerId, ...clean } = inv
        return cors(NextResponse.json(clean))
      }

      if (route === '/investigations' && method === 'GET') {
        if (!owner) return cors(NextResponse.json({ error: 'Autentificare necesară' }, { status: 401 }))
        const list = await db.collection('investigations')
          .find({ ownerId: owner.id }, { projection: { _id: 0, ownerId: 0 } })
          .sort({ updatedAt: -1 })
          .limit(50)
          .toArray()
        return cors(NextResponse.json(list))
      }

      if (invMatch) {
        const inv = await db.collection('investigations').findOne({ id: invMatch[1] }, { projection: { _id: 0 } })
        const level = investigations.access(inv, owner, admin.isAdmin(request))
        // Someone else's row answers exactly like a missing one.
        if (level === 'none') {
          return cors(NextResponse.json({ error: 'Not found' }, { status: 404 }))
        }
        if (method === 'GET') {
          const { ownerId, ...clean } = inv
          return cors(NextResponse.json(clean))
        }
        if (level !== 'owner') return cors(NextResponse.json({ error: 'Doar citire' }, { status: 403 }))
        if (method === 'PUT') {
          await db.collection('investigations').updateOne(
            { id: inv.id, ownerId: owner.id },
            { $set: { ...editable(await request.json()), updatedAt: new Date() } }
          )
          return cors(NextResponse.json({ success: true }))
        }
        if (method === 'DELETE') {
          await db.collection('investigations').deleteOne({ id: inv.id, ownerId: owner.id })
          return cors(NextResponse.json({ success: true }))
        }
      }
    }

    // ═══ ASSISTANT ACCESS: OAUTH, API KEYS, REST v1 (task 730) ═══
    // The MCP endpoint itself is app/mcp/route.js. Discovery documents reach
    // here through rewrites of /.well-known/* in next.config.js.
    if (path[0] === 'oauth' || path[0] === 'v1') {
      await oauth.ensureIndexes(db)
      const noStore = (body, status = 200) => {
        const res = NextResponse.json(body, { status })
        res.headers.set('Cache-Control', 'no-store')
        return cors(res)
      }

      if (path[0] === 'oauth' && path[1] === 'meta' && method === 'GET') {
        const doc = path[2] === 'as' ? oauth.authorizationServerMetadata()
          : path[2] === 'pr' ? oauth.protectedResourceMetadata() : null
        if (!doc) return noStore({ error: 'not found' }, 404)
        return cachedJson(doc, { sMaxAge: 3600, staleWhileRevalidate: 86400 })
      }

      if (path[0] === 'oauth' && path[1] === 'register' && method === 'POST') {
        const out = await oauth.registerClient(db, await request.json().catch(() => null))
        return noStore(out.body, out.status)
      }

      if (path[0] === 'oauth' && (path[1] === 'token' || path[1] === 'revoke') && method === 'POST') {
        const type = request.headers.get('content-type') || ''
        const form = type.includes('application/json')
          ? await request.json().catch(() => ({}))
          : Object.fromEntries(new URLSearchParams(await request.text()))
        if (path[1] === 'revoke') {
          await oauth.revokeToken(db, form.token)
          return noStore({})
        }
        const out = await oauth.token(db, form)
        return noStore(out.body, out.status)
      }

      // The authorize page (app/oauth/authorize) is a client page; these are
      // the calls it makes. Each one re-validates the request parameters.
      if (path[0] === 'oauth' && path[1] === 'authorize' && method === 'POST') {
        const body = await request.json().catch(() => ({}))
        const p = body.params && typeof body.params === 'object' ? body.params : {}
        const check = await oauth.checkAuthorizeRequest(db, p)
        if (!check.ok) {
          if (!check.redirect) return noStore({ error: check.error }, 400)
          const u = new URL(p.redirect_uri)
          u.searchParams.set('error', check.oauthError)
          u.searchParams.set('error_description', check.error)
          if (p.state) u.searchParams.set('state', p.state)
          u.searchParams.set('iss', oauth.ORIGIN)
          return noStore({ error: check.error, redirectTo: u.toString() }, 400)
        }
        const user = await accounts.currentUser(db, request)
        if (body.decision === 'allow' || body.decision === 'deny') {
          if (!user) return noStore({ error: 'Autentificare necesară' }, 401)
          const redirectTo = body.decision === 'allow'
            ? await oauth.createAuthCode(db, { userId: user.id, client: check.client, p })
            : oauth.denyRedirect(p)
          return noStore({ redirectTo })
        }
        return noStore({ clientName: check.clientName, redirectHost: check.redirectHost, email: user?.email || null })
      }

      if (path[0] === 'oauth' && path[1] === 'email-code' && method === 'POST') {
        const body = await request.json().catch(() => ({}))
        const email = accounts.normalizeEmail(body.email)
        if (!accounts.isValidEmail(email)) return noStore({ error: 'Email invalid' }, 400)
        if (await disposable.refuses(db, email)) return noStore({ error: disposable.refusalFor(email) }, 400)
        const { requestId, code, minutes } = await oauth.createEmailCode(db, email)
        const sent = await mail.sendEmail(email, mail.buildSignInCodeEmail({ code, minutes }))
        if (!sent) return noStore({ error: 'Nu am putut trimite emailul. Încearcă din nou în câteva minute.' }, 502)
        return noStore({ requestId })
      }

      if (path[0] === 'oauth' && path[1] === 'email-verify' && method === 'POST') {
        const body = await request.json().catch(() => ({}))
        const out = await oauth.consumeEmailCode(db, body.requestId, String(body.code || ''))
        if (out.error) return noStore({ error: out.error }, 400)
        const user = await accounts.findOrCreateUser(db, out.email)
        const secret = await accounts.createSession(db, user.id, request.headers.get('user-agent'))
        const res = noStore({ email: user.email })
        res.headers.set('Set-Cookie', accounts.sessionCookieHeader(secret))
        return res
      }

      // What /cont lists and revokes: connected assistants and API keys.
      if (path[0] === 'oauth' && path[1] === 'grants') {
        const user = await accounts.currentUser(db, request)
        if (!user) return noStore({ error: 'Autentificare necesară' }, 401)
        if (method === 'GET' && !path[2]) return noStore({ grants: await oauth.listGrants(db, user.id) })
        if (method === 'DELETE' && path[2]) {
          return noStore({ success: await oauth.revokeGrant(db, path[2], user.id) })
        }
      }

      if (path[0] === 'v1' && path[1] === 'keys') {
        const user = await accounts.currentUser(db, request)
        if (!user) return noStore({ error: 'Autentificare necesară' }, 401)
        if (method === 'GET' && !path[2]) return noStore({ keys: await oauth.listApiKeys(db, user.id) })
        if (method === 'POST' && !path[2]) {
          const out = await oauth.createApiKey(db, user.id)
          return out.error ? noStore({ error: out.error }, 400) : noStore(out, 201)
        }
        if (method === 'DELETE' && path[2]) return noStore({ success: await oauth.deleteApiKey(db, user.id, path[2]) })
      }

      // REST v1: the same tools as /mcp, for the CLI. A browser session is
      // accepted too so /cont can show today's usage.
      if (path[0] === 'v1' && method === 'GET') {
        const user = (await oauth.authenticate(db, request)) || (path[1] === 'usage' ? await accounts.currentUser(db, request) : null)
        if (!user) {
          const res = noStore({ success: false, code: 'unauthorized', error: 'Cheie API lipsă sau invalidă. Creează una pe https://www.paianjenul.ro/cont' }, 401)
          res.headers.set('WWW-Authenticate', 'Bearer')
          return res
        }
        if (path[1] === 'usage') {
          const u = await lookup.usageToday(db, user)
          return noStore({ success: true, data: { plan: user.entitled ? 'pro' : 'free', used: u.used, limit: u.limit, email: user.email } })
        }
        const q = Object.fromEntries(new URL(request.url).searchParams)
        let call = null
        if (path[1] === 'search' && !path[2]) call = ['search_companies', { query: q.q, limit: q.limit }]
        else if (path[1] === 'company' && path[2] && !path[3]) call = ['get_company', { cui: path[2] }]
        else if (path[1] === 'company' && path[2] && path[3] === 'financials') call = ['get_financials', { cui: path[2], years: q.years }]
        else if (path[1] === 'vat' && path[2]) call = ['check_vat', { cui: path[2] }]
        else if (path[1] === 'company' && path[2] && path[3] === 'connections') call = ['get_connections', { cui: path[2], skipProxies: q.skipProxies === '1' || q.skipProxies === 'true' }]
        else if (path[1] === 'company' && path[2] && path[3] === 'satellite') call = ['get_satellite_view', { cui: path[2] }]
        else if (path[1] === 'company' && path[2] && path[3] === 'contracts') call = ['get_public_contracts', { cui: path[2], limit: q.limit !== undefined && /^\d+$/.test(q.limit) ? Number(q.limit) : undefined }]
        else if (path[1] === 'company' && path[2] && path[3] === 'courts') call = ['get_court_cases', { cui: path[2], limit: q.limit !== undefined && /^\d+$/.test(q.limit) ? Number(q.limit) : undefined }]
        else if (path[1] === 'company' && path[2] && path[3] === 'risk') call = ['get_risk_analysis', { cui: path[2] }]
        else if (path[1] === 'sanctions' && !path[2]) call = ['check_sanctions', { cui: q.cui, name: q.name }]
        else if (path[1] === 'person' && !path[2]) call = ['search_person', { name: q.name }]
        else if (path[1] === 'person' && path[2] === 'portfolio') call = ['get_person_portfolio', { name: q.name, cui: q.cui }]
        else if (path[1] === 'companies' && !path[2]) call = ['list_companies', { caen: q.caen, county: q.county, includeInactive: q.includeInactive === '1' || q.includeInactive === 'true', limit: q.limit !== undefined && /^\d+$/.test(q.limit) ? Number(q.limit) : undefined, offset: q.offset !== undefined && /^\d+$/.test(q.offset) ? Number(q.offset) : undefined }]
        else if (path[1] === 'advanced') {
          const args = { ...q }
          for (const k of ['minTurnover', 'maxTurnover', 'minEmployees', 'maxEmployees', 'year', 'limit', 'offset']) {
            if (args[k] !== undefined) args[k] = /^\d+$/.test(args[k]) ? Number(args[k]) : args[k]
          }
          call = ['advanced_search', args]
        }
        if (!call) return noStore({ success: false, code: 'not_found', error: `Route ${route} not found` }, 404)
        for (const k of Object.keys(call[1])) if (call[1][k] === undefined) delete call[1][k]
        if (call[1].limit !== undefined && /^\d+$/.test(call[1].limit)) call[1].limit = Number(call[1].limit)
        if (call[1].years !== undefined && /^\d+$/.test(call[1].years)) call[1].years = Number(call[1].years)
        const out = await lookup.run(db, user, call[0], call[1])
        if (out.ok) return noStore({ success: true, data: out.data, text: out.text })
        const status = { bad_input: 400, not_found: 404, pro_required: 402, limit: 429, upstream: 502 }[out.code] || 400
        return noStore({ success: false, code: out.code, error: out.text }, status)
      }
    }

    // ═══ AUTH: SIGN-IN LINK ═══
    // POST /api/auth/request-link  body: { email }
    // Always answers the same way whether or not the address is already an
    // account, so the endpoint cannot be used to test who has one. The one
    // exception is a throwaway mailbox: refused, unless its account ever paid.
    if (path[0] === 'auth' && path[1] === 'request-link' && method === 'POST') {
      const body = await request.json().catch(() => ({}))
      const email = accounts.normalizeEmail(body.email)
      if (!accounts.isValidEmail(email)) {
        return cors(NextResponse.json({ error: 'Email invalid' }, { status: 400 }))
      }
      const db = await connectToMongo()
      if (await disposable.refuses(db, email)) {
        return cors(NextResponse.json({ error: disposable.refusalFor(email) }, { status: 400 }))
      }
      const user = await accounts.findOrCreateUser(db, email)
      const token = await accounts.createSignInToken(db, user.id, email)

      const next = typeof body.next === 'string' && body.next.startsWith('/') ? body.next : '/cont'
      const base = process.env.NEXT_PUBLIC_BASE_URL || new URL(request.url).origin
      const url = `${base}/api/auth/verify?t=${encodeURIComponent(token)}&next=${encodeURIComponent(next)}`

      const sent = await mail.sendEmail(email, mail.buildSignInEmail({
        url,
        expiresMinutes: Math.round(accounts.TOKEN_TTL_MS / 60000),
      }))
      // A mail outage is ours, not the visitor's: say so plainly instead of
      // claiming a link is on its way.
      if (!sent) {
        return cors(NextResponse.json(
          { error: 'Nu am putut trimite emailul. Încearcă din nou în câteva minute.' },
          { status: 502 }
        ))
      }
      return cors(NextResponse.json({ success: true, message: 'Ți-am trimis linkul de conectare.' }))
    }

    // ═══ AUTH: VERIFY ═══
    // GET shows a confirm button, POST consumes the token. Same reason the
    // unsubscribe route below is split this way: mail scanners prefetch links,
    // and a prefetch must not burn a single-use sign-in token.
    if (path[0] === 'auth' && path[1] === 'verify' && (method === 'GET' || method === 'POST')) {
      const url = new URL(request.url)
      const token = (url.searchParams.get('t') || '').trim()
      const next = (url.searchParams.get('next') || '/cont')
      const safeNext = next.startsWith('/') ? next : '/cont'

      const page = (title, text, extra = '') => new NextResponse(
        '<!doctype html><html lang="ro"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
        `<meta name="robots" content="noindex"><title>${title} | Paianjenul</title></head>` +
        '<body style="margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;box-sizing:border-box;background:#0B0E15;color:#EAE5D8;font-family:Georgia,serif">' +
        `<div style="max-width:420px;text-align:center"><h1 style="font-weight:500;font-size:26px;margin:0">${title}</h1>` +
        `<p style="margin:12px 0 0;color:#8C94A6;font:15px/1.6 system-ui,sans-serif">${text}</p>${extra}` +
        '<p style="margin:28px 0 0;font:13px system-ui,sans-serif"><a href="https://www.paianjenul.ro" style="color:#C9A55C">paianjenul.ro</a></p></div></body></html>',
        { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } }
      )

      if (!/^[A-Za-z0-9_-]{16,128}$/.test(token)) {
        return page('Link incomplet', 'Linkul de conectare nu e complet. Cere altul din pagina de cont.')
      }
      if (method === 'GET') {
        return page('Conectare', 'Confirmă și intri în contul tău.',
          '<form method="post" style="margin:22px 0 0"><button type="submit" style="cursor:pointer;border:0;border-radius:10px;background:#C9A55C;color:#0B0E15;padding:12px 22px;font:600 15px system-ui,sans-serif">Intră în cont</button></form>')
      }

      const db = await connectToMongo()
      const row = await accounts.consumeSignInToken(db, token)
      if (!row) {
        return page('Link expirat', 'Linkul a fost deja folosit sau a expirat. Cere altul din pagina de cont.')
      }
      const secret = await accounts.createSession(db, row.userId, request.headers.get('user-agent'))
      const base = process.env.NEXT_PUBLIC_BASE_URL || url.origin
      const res = NextResponse.redirect(`${base}${safeNext}`, { status: 303 })
      res.headers.set('Set-Cookie', accounts.sessionCookieHeader(secret))
      res.headers.set('Cache-Control', 'no-store')
      return res
    }

    // ═══ AUTH: SIGN OUT ═══
    if (path[0] === 'auth' && path[1] === 'signout' && method === 'POST') {
      const db = await connectToMongo()
      await accounts.destroySession(db, accounts.readSessionCookie(request))
      const res = NextResponse.json({ success: true })
      res.headers.set('Set-Cookie', accounts.sessionCookieHeader(null))
      res.headers.set('Cache-Control', 'no-store')
      return cors(res)
    }

    // ═══ CURRENT ACCOUNT ═══
    if (path[0] === 'me' && method === 'GET') {
      const db = await connectToMongo()
      const { pro, source, user } = await accounts.resolveEntitlement(db, request)
      const res = NextResponse.json({
        success: true,
        data: { pro, source, user: accounts.publicUser(user) },
      })
      res.headers.set('Cache-Control', 'no-store')
      return cors(res)
    }

    // ═══ ACCOUNT DELETION (GDPR Art. 17) ═══
    // POST /api/account/delete  body { confirm: <the account's email> }
    // Typing the address is the confirmation step, and it also means a forged
    // cross-site POST cannot delete an account without knowing its email.
    if (path[0] === 'account' && path[1] === 'delete' && method === 'POST') {
      const db = await connectToMongo()
      const user = await accounts.currentUser(db, request)
      if (!user) {
        return cors(NextResponse.json({ error: 'Trebuie să fii conectat.' }, { status: 401 }))
      }
      const body = await request.json().catch(() => ({}))
      if (accounts.normalizeEmail(body.confirm) !== user.email) {
        return cors(NextResponse.json({ error: 'Scrie adresa de email a contului ca să confirmi ștergerea.' }, { status: 400 }))
      }
      let out
      try {
        out = await erasure.eraseAccount(db, user, billing.getStripe())
      } catch (err) {
        if (err.stage !== 'stripe') throw err
        console.error('Account deletion stopped at Stripe, nothing deleted:', err.code || err.message)
        return cors(NextResponse.json(
          { error: 'Nu am putut închide abonamentul în Stripe, așa că nu am șters nimic. Încearcă din nou în câteva minute sau scrie-ne la contact@paianjenul.ro.' },
          { status: 502 }
        ))
      }
      const res = NextResponse.json({
        success: true,
        message: 'Contul tău și datele legate de el au fost șterse.',
        data: { ref: out.ref, deleted: out.deleted, kept: out.kept },
      })
      res.headers.set('Set-Cookie', accounts.sessionCookieHeader(null))
      res.headers.set('Cache-Control', 'no-store')
      return cors(res)
    }

    // ═══ BILLING: WITHDRAWAL FROM THE CONTRACT (OUG 18/2026) ═══
    // GET  /api/billing/withdrawal  -> { eligible, paidAt, deadline, amount, currency }
    // POST /api/billing/withdraw    body { name } -> cancels now, refunds the first payment
    // /cont shows the function only while GET says eligible; the POST checks
    // the 14 days again against Stripe, never against the client.
    if (path[0] === 'billing' && (path[1] === 'withdrawal' || path[1] === 'withdraw')) {
      const db = await connectToMongo()
      const user = await accounts.currentUser(db, request)
      if (!user) {
        return cors(NextResponse.json({ error: 'Trebuie să fii conectat.' }, { status: 401 }))
      }
      const stripe = billing.getStripe()
      const noStore = res => { res.headers.set('Cache-Control', 'no-store'); return cors(res) }

      if (path[1] === 'withdrawal' && method === 'GET') {
        const { first, ...check } = await withdrawal.eligibility(db, stripe, user)
        return noStore(NextResponse.json({ success: true, data: check }))
      }

      if (path[1] === 'withdraw' && method === 'POST') {
        const body = await request.json().catch(() => ({}))
        const out = await withdrawal.withdraw(db, stripe, user, {
          name: body.name,
          notifyTo: process.env.FEEDBACK_NOTIFY_EMAIL || 'feedback@example.com',
        })
        const REFUSED = {
          'name-required': [400, 'Scrie-ți numele, ca să știm cine se retrage.'],
          'no-subscription': [400, 'Nu ai un abonament Pro.'],
          'no-payment': [400, 'Nu găsim nicio plată pentru abonamentul tău.'],
          expired: [403, 'Cele 14 zile de la prima plată au trecut.'],
          withdrawn: [409, 'Te-ai retras deja din acest contract.'],
          'in-progress': [409, 'Retragerea ta e deja în lucru.'],
          'stripe-unavailable': [503, 'Plățile nu sunt configurate. Scrie-ne la contact@paianjenul.ro și facem retragerea manual.'],
        }
        if (out.error) {
          const [status, error] = REFUSED[out.error] || [400, 'Retragerea nu a mers.']
          return noStore(NextResponse.json({ error, reason: out.error }, { status }))
        }
        const { row, outcome } = out
        const done = row.status === 'completed'
        return noStore(NextResponse.json({
          success: true,
          message: done
            ? 'Te-ai retras din contract. Abonamentul e anulat, iar prima plată îți revine pe același card în cel mult 14 zile.'
            : 'Am înregistrat retragerea ta. Rambursarea nu a mers automat, așa că o facem noi în cel mult 14 zile.',
          data: { at: row.at, status: row.status, amount: row.amount, currency: row.currency, refund: outcome.refund && outcome.refund.status },
        }))
      }
      return noStore(NextResponse.json({ error: 'Method not allowed' }, { status: 405 }))
    }

    // ═══ BILLING: CHECKOUT ═══
    // POST /api/billing/checkout  body: { plan: 'monthly' | 'annual' }
    // Creates nothing in Stripe beyond a Customer and a Checkout Session; the
    // product, the prices and the intro coupon are configured in the Dashboard
    // and reach this code as env ids.
    if (path[0] === 'billing' && path[1] === 'checkout' && method === 'POST') {
      const stripe = billing.getStripe()
      if (!stripe) {
        return cors(NextResponse.json({ error: 'Plățile nu sunt configurate.' }, { status: 503 }))
      }
      const db = await connectToMongo()
      const user = await accounts.currentUser(db, request)
      if (!user) {
        return cors(NextResponse.json({ error: 'Trebuie să fii conectat.' }, { status: 401 }))
      }

      const body = await request.json().catch(() => ({}))
      const plan = billing.planFor(body.plan || 'monthly')
      if (!plan) {
        return cors(NextResponse.json({ error: 'Plan necunoscut.' }, { status: 400 }))
      }
      const price = process.env[plan.priceEnv]
      if (!price) {
        console.error(`Checkout blocked: ${plan.priceEnv} is not set`)
        return cors(NextResponse.json({ error: 'Planul nu este configurat.' }, { status: 503 }))
      }

      // The customer is created before the session, so the webhook always has
      // a customer id that already maps to an account.
      let customerId = user.stripeCustomerId
      if (!customerId) {
        const customer = await stripe.customers.create({
          email: user.email,
          metadata: { userId: user.id, product: plan.product },
        })
        customerId = customer.id
        await db.collection('users').updateOne({ id: user.id }, { $set: { stripeCustomerId: customerId } })
      }

      const base = process.env.NEXT_PUBLIC_BASE_URL || new URL(request.url).origin
      const params = {
        mode: 'subscription',
        customer: customerId,
        line_items: [{ price, quantity: 1 }],
        success_url: `${base}/cont?checkout=success&session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${base}/cont?checkout=cancelled`,
        client_reference_id: user.id,
        // A firm buying Pro needs its name, tax code and address on the
        // invoice. Romania's only tax-id type in Checkout is the RO VAT code,
        // so a firm that is not a VAT payer types RO before its CUI. On an
        // existing Customer, Checkout saves these only with customer_update.
        tax_id_collection: { enabled: true },
        billing_address_collection: 'required',
        customer_update: { name: 'auto', address: 'auto' },
        metadata: { product: plan.product, userId: user.id },
        // Lifecycle events carry no session metadata, so the tag is stamped on
        // the subscription too; without it the webhook cannot tell a
        // paianjenul subscription from another product on the shared account.
        subscription_data: { metadata: { product: plan.product, userId: user.id } },
      }

      // The monthly plan is 15 EUR for three months, then
      // 29 EUR: one coupon on the 29 price, never a second product.
      // `discounts` and `allow_promotion_codes` are mutually exclusive.
      const introCoupon = body.plan === 'annual' ? null : process.env.STRIPE_COUPON_PRO_INTRO
      if (introCoupon) params.discounts = [{ coupon: introCoupon }]
      else params.allow_promotion_codes = true

      if (process.env.STRIPE_AUTOMATIC_TAX === '1') params.automatic_tax = { enabled: true }

      const branding = billing.brandingSettings()
      if (branding) params.branding_settings = branding

      const session = await stripe.checkout.sessions.create(params, {
        idempotencyKey: `checkout:${user.id}:${plan.product}:${Math.floor(Date.now() / 60000)}`,
      })
      const res = NextResponse.json({ success: true, data: { url: session.url } })
      res.headers.set('Cache-Control', 'no-store')
      return cors(res)
    }

    // ═══ BILLING: PORTAL ═══
    // Cancellation, card updates and invoices all live in Stripe's portal;
    // the site ships no billing forms of its own.
    if (path[0] === 'billing' && path[1] === 'portal' && method === 'POST') {
      const stripe = billing.getStripe()
      if (!stripe) {
        return cors(NextResponse.json({ error: 'Plățile nu sunt configurate.' }, { status: 503 }))
      }
      const db = await connectToMongo()
      const user = await accounts.currentUser(db, request)
      if (!user) {
        return cors(NextResponse.json({ error: 'Trebuie să fii conectat.' }, { status: 401 }))
      }
      if (!user.stripeCustomerId) {
        return cors(NextResponse.json({ error: 'Nu ai încă un abonament.' }, { status: 400 }))
      }
      const base = process.env.NEXT_PUBLIC_BASE_URL || new URL(request.url).origin
      const portal = await stripe.billingPortal.sessions.create({
        customer: user.stripeCustomerId,
        return_url: `${base}/cont`,
      })
      const res = NextResponse.json({ success: true, data: { url: portal.url } })
      res.headers.set('Cache-Control', 'no-store')
      return cors(res)
    }

    // ═══ BILLING: WEBHOOK ═══
    // The only writer of entitlement. Never CORS'd and never rate limited:
    // Stripe calls it server to server and retries 5xx for days.
    if (path[0] === 'billing' && path[1] === 'webhook' && method === 'POST') {
      return handleStripeWebhook(request)
    }

    // ═══ WATCHLIST ═══
    // GET    /api/watchlist          list the account's monitored companies
    // POST   /api/watchlist          body { cui, name }   (Pro only)
    // DELETE /api/watchlist?cui=123  stop monitoring
    if (path[0] === 'watchlist' && ['GET', 'POST', 'DELETE'].includes(method)) {
      const db = await connectToMongo()
      const { pro, user } = await accounts.resolveEntitlement(db, request)
      // A comp key proves entitlement but names no account, and a watchlist
      // row has to belong to someone the monthly sweep can email.
      if (!user) {
        return cors(NextResponse.json({ error: 'Trebuie să fii conectat.' }, { status: 401 }))
      }

      if (method === 'GET') {
        const items = await watchlist.listWatches(db, user.id)
        const res = NextResponse.json({ success: true, data: { pro, items } })
        res.headers.set('Cache-Control', 'no-store')
        return cors(res)
      }

      if (!pro) {
        return cors(NextResponse.json(
          { error: 'Monitorizarea firmelor este inclusă în abonamentul Pro.' },
          { status: 402 }
        ))
      }

      if (method === 'POST') {
        const body = await request.json().catch(() => ({}))
        const cui = parseInt(String(body.cui || '').replace(/^ro/i, ''), 10)
        if (!Number.isInteger(cui) || cui <= 0) {
          return cors(NextResponse.json({ error: 'CUI invalid' }, { status: 400 }))
        }
        try {
          const { created } = await watchlist.addWatch(db, user.id, { cui, name: (body.name || '').trim() })
          return cors(NextResponse.json({
            success: true,
            message: created ? 'Firma e acum monitorizată. Te anunțăm lunar dacă se schimbă ceva.' : 'Firma era deja monitorizată.',
          }))
        } catch (e) {
          if (e.code === 'WATCH_LIMIT') {
            return cors(NextResponse.json({ error: e.message }, { status: 409 }))
          }
          throw e
        }
      }

      const cui = parseInt(new URL(request.url).searchParams.get('cui') || '', 10)
      if (!Number.isInteger(cui)) {
        return cors(NextResponse.json({ error: 'CUI invalid' }, { status: 400 }))
      }
      const removed = await watchlist.removeWatch(db, user.id, cui)
      return cors(NextResponse.json({ success: true, removed }))
    }

    // ═══ EMAIL SUBSCRIBE ═══
    // Nobody is subscribed without a consent the form really shows (a ticked
    // box, or the landing form's own consent line), and the subscriber row
    // keeps when, which text and which form.
    if (path[0] === 'subscribe' && method === 'POST') {
      const body = await request.json()
      const email = (body.email || '').trim().toLowerCase()
      if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return cors(NextResponse.json({ error: 'Email invalid' }, { status: 400 }))
      }
      const db = await connectToMongo()
      // The email gate sends this call beside the sign-in one, so a throwaway
      // address refused there must not join the newsletter here.
      if (await disposable.refuses(db, email)) {
        return cors(NextResponse.json({ error: disposable.refusalFor(email) }, { status: 400 }))
      }
      // A Teams lead is a sales conversation, not a newsletter signup, so the
      // owner hears about it now, even when the address is already subscribed.
      const teamsLead = body.source === 'landing-teams'
      const TEAMS_THANKS = 'Mulțumim! Revenim pe email cu o ofertă.'
      if (teamsLead) {
        // Kept apart from subscribers: an address already on the newsletter
        // would otherwise lose the fact that it asked for a Teams offer.
        await db.collection('leads').insertOne({
          email, kind: 'teams-api', source: body.source, createdAt: new Date(),
        })
        const notify = process.env.FEEDBACK_NOTIFY_EMAIL || 'feedback@example.com'
        await mail.sendEmail(notify, {
          subject: 'Paianjenul: cerere ofertă Echipe și API',
          text: `Cineva a cerut o ofertă pentru Echipe și API.\n\nEmail: ${email}\nData: ${new Date().toISOString()}`,
          html: `<p>Cineva a cerut o ofertă pentru Echipe și API.</p><p>Email: <b>${mail.esc(email)}</b></p>`,
        })
      }
      const consent = consentRecord(body)
      if (!consent) {
        if (teamsLead) return cors(NextResponse.json({ success: true, message: TEAMS_THANKS }))
        return cors(NextResponse.json({ error: 'Abonarea la noutăți cere acordul tău.' }, { status: 400 }))
      }
      const outcome = await newsletter.subscribe(db, email, consent)
      if (teamsLead) return cors(NextResponse.json({ success: true, message: TEAMS_THANKS }))
      return cors(NextResponse.json({ success: true, message: outcome === 'already' ? 'Ești deja abonat!' : 'Mulțumim! Te vom ține la curent.' }))
    }

    // ═══ EMAIL UNSUBSCRIBE ═══
    // Link and List-Unsubscribe target of scripts/paianjenul-mail. GET only
    // shows a confirm button because mail scanners prefetch links; POST (the
    // button, or a mail client's RFC 8058 one-click) deletes the address, as
    // the privacy page promises emails are kept only until unsubscribing.
    if (path[0] === 'unsubscribe' && (method === 'GET' || method === 'POST')) {
      const token = (new URL(request.url).searchParams.get('t') || '').trim()
      const page = (title, text, extra = '') => new NextResponse(
        '<!doctype html><html lang="ro"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
        `<meta name="robots" content="noindex"><title>${title} | Paianjenul</title></head>` +
        '<body style="margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;box-sizing:border-box;background:#0B0E15;color:#EAE5D8;font-family:Georgia,serif">' +
        `<div style="max-width:420px;text-align:center"><h1 style="font-weight:500;font-size:26px;margin:0">${title}</h1>` +
        `<p style="margin:12px 0 0;color:#8C94A6;font:15px/1.6 system-ui,sans-serif">${text}</p>${extra}` +
        '<p style="margin:28px 0 0;font:13px system-ui,sans-serif"><a href="https://www.paianjenul.ro" style="color:#C9A55C">paianjenul.ro</a></p></div></body></html>',
        { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } }
      )
      if (!/^[A-Za-z0-9_-]{8,64}$/.test(token)) {
        return page('Link incomplet', 'Linkul de dezabonare nu e complet. Scrie-ne la contact@paianjenul.ro și te scoatem din listă.')
      }
      const col = (await connectToMongo()).collection('subscribers')
      if (method === 'GET') {
        const found = await col.findOne({ unsubToken: token }, { projection: { _id: 1 } })
        if (!found) return page('Nu mai ești în listă', 'Adresa ta nu primește emailuri de la Paianjenul.')
        return page('Dezabonare', 'Confirmă și nu mai primești emailuri de la Paianjenul.',
          '<form method="post" style="margin:22px 0 0"><button type="submit" style="cursor:pointer;border:0;border-radius:10px;background:#C9A55C;color:#0B0E15;padding:12px 22px;font:600 15px system-ui,sans-serif">Confirmă dezabonarea</button></form>')
      }
      await col.deleteOne({ unsubToken: token })
      return page('Te-am dezabonat', 'Adresa ta a fost ștearsă din listă. Nu mai primești emailuri de la Paianjenul.')
    }

    // ═══ FEEDBACK: OWNER ACTIONS FROM EMAIL (task 728) ═══
    // GET /api/feedback/action?id=&a=go|reject|merge&t=[&s=sha] shows a confirm
    // button only, because mail scanners prefetch links; POST from that button
    // sets a flag the VPS runner (scripts/feedback-agent.js) acts on.
    if (path[0] === 'feedback' && path[1] === 'action' && (method === 'GET' || method === 'POST')) {
      const q = new URL(request.url).searchParams
      const id = q.get('id') || ''
      const action = q.get('a') || ''
      const sha = q.get('s') || ''
      const token = q.get('t') || ''
      const LABEL = { go: 'Pornește agentul', reject: 'Respinge cererea', merge: 'Publică pe paianjenul.ro' }
      const page = (title, text, extra = '') => new NextResponse(
        '<!doctype html><html lang="ro"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
        `<meta name="robots" content="noindex"><title>${mail.esc(title)} | Paianjenul</title></head>` +
        '<body style="margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;box-sizing:border-box;background:#0B0E15;color:#EAE5D8;font-family:Georgia,serif">' +
        `<div style="max-width:460px;text-align:center"><h1 style="font-weight:500;font-size:26px;margin:0">${mail.esc(title)}</h1>` +
        `<p style="margin:12px 0 0;color:#8C94A6;font:15px/1.6 system-ui,sans-serif">${text}</p>${extra}` +
        '<p style="margin:28px 0 0;font:13px system-ui,sans-serif"><a href="https://www.paianjenul.ro/cereri" style="color:#C9A55C">Cererile publice</a></p></div></body></html>',
        { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } }
      )
      if (!feedbackActions.verify(id, action, sha, token)) {
        return page('Link invalid', 'Linkul nu e valid sau nu e complet.')
      }
      const col = (await connectToMongo()).collection('feedback')
      const doc = await col.findOne({ _id: new ObjectId(id) })
      if (!doc) return page('Cererea nu există', 'Nu am găsit cererea.')
      const title = mail.esc(doc.publicTitle || doc.title)

      if (method === 'GET') {
        return page(LABEL[action], `<b style="color:#EAE5D8">${title}</b>`,
          `<form method="post" style="margin:22px 0 0"><button type="submit" style="cursor:pointer;border:0;border-radius:10px;background:#C9A55C;color:#0B0E15;padding:12px 22px;font:600 15px system-ui,sans-serif">${LABEL[action]}</button></form>`)
      }

      const now = new Date()
      if (action === 'go') {
        if (doc.agentRequestedAt) return page('Agentul e deja pornit', `${title}<br>Primești un email cu rezultatul.`)
        await col.updateOne({ _id: doc._id }, { $set: { agentRequestedAt: now } })
        return page('Agentul pornește', `${title}<br>Investighează și construiește în câteva minute. Primești un email cu previzualizarea.`)
      }
      if (action === 'reject') {
        await col.updateOne({ _id: doc._id }, { $set: { ownerRejectedAt: now, public: false, publicStatus: 'rejected' } })
        return page('Cerere respinsă', `${title}<br>Nu mai apare pe pagina publică.`)
      }
      // merge: only the exact commit the owner previewed
      if (doc.agentPr?.sha !== sha) return page('Versiune depășită', 'Linkul e pentru o versiune mai veche a modificării. Folosește ultimul email.')
      if (doc.mergeRequestedAt) return page('Publicarea e deja în curs', `${title}<br>Primești un email când e live.`)
      await col.updateOne({ _id: doc._id }, { $set: { mergeRequestedAt: now } })
      return page('Se publică', `${title}<br>Primești un email când e live pe paianjenul.ro.`)
    }

    // ═══ FEEDBACK ═══
    if (path[0] === 'feedback' && method === 'POST') {
      const body = await request.json()
      const type = (body.type || '').trim()
      const title = (body.title || '').trim()
      const description = (body.description || '').trim()
      const email = (body.email || '').trim().toLowerCase()
      if (!title || !type) {
        return cors(NextResponse.json({ error: 'Titlu și tip sunt obligatorii' }, { status: 400 }))
      }
      if (!['bug', 'feature', 'idee'].includes(type)) {
        return cors(NextResponse.json({ error: 'Tip invalid' }, { status: 400 }))
      }
      if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return cors(NextResponse.json({ error: 'Email invalid' }, { status: 400 }))
      }
      const db = await connectToMongo()
      const user = await accounts.currentUser(db, request).catch(() => null)
      const replyTo = user?.email || email || null
      if (email && await disposable.refuses(db, email)) {
        return cors(NextResponse.json({ error: disposable.refusalFor(email) }, { status: 400 }))
      }
      if (replyTo && replyTo !== email && await disposable.refuses(db, replyTo)) {
        return cors(NextResponse.json({ error: disposable.refusalFor(replyTo) }, { status: 400 }))
      }
      const col = db.collection('feedback')
      const { insertedId } = await col.insertOne({
        type,
        title: title.slice(0, 200),
        description: description ? description.slice(0, 4000) : null,
        email: replyTo,
        userId: user?.id || null,
        status: 'new',
        createdAt: new Date(),
        userAgent: request.headers.get('user-agent') || null,
      })
      // A failed confirmation must not fail the submission: the request is
      // already stored and the owner is notified by the cron either way.
      const confirmed = replyTo ? await mail.sendEmail(replyTo, mail.buildRequestReceivedEmail()) : false
      return cors(NextResponse.json({
        success: true,
        id: String(insertedId),
        confirmed,
        message: 'Mulțumim! Am primit cererea.',
      }))
    }

    // ═══ PUBLIC REQUESTS BOARD (/cereri) ═══
    // GET  /api/requests?vid=...          approved requests, never raw text
    // POST /api/requests/:id/like {vid}   toggles this visitor's like
    if (path[0] === 'requests' && path.length === 1 && method === 'GET') {
      const vid = (new URL(request.url).searchParams.get('vid') || '').slice(0, 64) || null
      const db = await connectToMongo()
      const items = await requestsBoard.listPublic(db, vid)
      const res = NextResponse.json({ success: true, items })
      res.headers.set('Cache-Control', 'no-store')
      return cors(res)
    }

    if (path[0] === 'requests' && path[2] === 'like' && method === 'POST') {
      const clientIp = getClientIp(request)
      if (isRateLimited(`like:${clientIp}`, RATE_LIMIT_MAX)) {
        return cors(NextResponse.json({ error: 'Prea multe cereri.' }, { status: 429, headers: { 'Retry-After': '60' } }))
      }
      const body = await request.json().catch(() => ({}))
      const vid = typeof body.vid === 'string' ? body.vid.trim().slice(0, 64) : ''
      if (vid.length < 8) {
        return cors(NextResponse.json({ error: 'Vizitator necunoscut' }, { status: 400 }))
      }
      const db = await connectToMongo()
      if (!likeIndexesReady) {
        await requestsBoard.ensureIndexes(db)
        likeIndexesReady = true
      }
      const result = await requestsBoard.toggleLike(db, path[1], vid, clientIp)
      if (result.error) {
        return cors(NextResponse.json({ error: 'Cererea nu există' }, { status: 404 }))
      }
      return cors(NextResponse.json({ success: true, ...result }))
    }

    // ═══ AD REQUEST (advertise inquiry) ═══
    if (path[0] === 'ad-request' && method === 'POST') {
      const body = await request.json()
      const name = (body.name || '').trim()
      const contact = (body.contact || '').trim()
      const message = (body.message || '').trim()
      if (!name || !contact) {
        return cors(NextResponse.json({ error: 'Numele și contactul sunt obligatorii' }, { status: 400 }))
      }
      const db = await connectToMongo()
      const col = db.collection('ad_requests')
      await col.insertOne({
        name,
        contact,
        message: message || null,
        status: 'new',
        createdAt: new Date(),
        userAgent: request.headers.get('user-agent') || null,
      })
      const adText = `Cerere reclamă nouă\n\nNume: ${name}\nContact: ${contact}${message ? `\nMesaj: ${message.slice(0, 2000)}` : ''}\n\n${new Date().toLocaleString('ro-RO', { timeZone: 'Europe/Bucharest' })}`
      await mail.sendEmail(process.env.FEEDBACK_NOTIFY_EMAIL || 'feedback@example.com', {
        subject: 'Paianjenul: cerere reclamă',
        text: adText,
        html: `<pre style="font-family:inherit;white-space:pre-wrap">${mail.esc(adText)}</pre>`,
      })
      return cors(NextResponse.json({ success: true, message: 'Mulțumim! Te contactăm în curând.' }))
    }

    return cors(NextResponse.json({ error: `Route ${route} not found` }, { status: 404 }))
  } catch (error) {
    console.error('API Error:', error)
    return cors(NextResponse.json({ error: 'Internal server error' }, { status: 500 }))
  }
}

export const GET = handler
export const POST = handler
export const PUT = handler
export const DELETE = handler
export const PATCH = handler
