// Stripe wiring for the Pro subscription. Pure helpers live at the top so the
// webhook's routing, its status mapping and its product allow-list can be
// tested without Mongo, the network or a Stripe account.
//
// Prices come from env, never from code: the owner creates them once in the
// Dashboard and sets the ids. Nothing in this module creates a product, a
// price or a coupon.

// Stripe account is shared with freeapp, avocatul, mydearfriend and
// portrait.codes, and Stripe delivers every event to every endpoint
// subscribed on the account. This stays an ALLOW-LIST: accepting an untagged
// session is what caused the 2026-08-04 cross-product leak on freeapp.
const PRODUCT_MONTHLY = 'paianjenul-pro-monthly'
const PRODUCT_ANNUAL = 'paianjenul-pro-annual'
const SUBSCRIPTION_PRODUCTS = [PRODUCT_MONTHLY, PRODUCT_ANNUAL]

// Stripe's own spelling is `canceled`, one L. The full v22 status union is
// active, canceled, incomplete, incomplete_expired, past_due, paused,
// trialing, unpaid. `past_due` keeps access on purpose: Stripe retries a
// failed renewal for roughly two weeks and most expired cards recover inside
// that window. Access ends at `unpaid`, where Stripe parks a subscription
// once it has given up retrying.
const ENTITLED_STATUSES = ['active', 'trialing', 'past_due']

function isProProduct(product) {
  return SUBSCRIPTION_PRODUCTS.indexOf(product) !== -1
}

function isEntitled(status) {
  return ENTITLED_STATUSES.indexOf(status) !== -1
}

// Stripe sends related objects either expanded or as a bare id string
// depending on the event, so every id read goes through here.
function idOf(value) {
  if (!value) return null
  if (typeof value === 'string') return value
  return value.id || null
}

function tagOf(metadata) {
  return (metadata && typeof metadata.product === 'string' && metadata.product) || null
}

function resolveSubscriptionProduct(subscription) {
  return tagOf(subscription && subscription.metadata)
}

// invoice.* is the awkward one. In v22 an Invoice has NO top-level
// `subscription` property, and its own `metadata` belongs to the invoice
// (nothing sets it), so reading `invoice.metadata.product` would silently drop
// every payment failure. The subscription's tag arrives as an immutable
// snapshot under parent.subscription_details; the line items carry it too,
// which covers invoices predating that snapshot field.
function resolveInvoiceProduct(invoice) {
  const details = invoice && invoice.parent && invoice.parent.subscription_details
  const snapshot = tagOf(details && details.metadata)
  if (snapshot) return snapshot

  const lines = (invoice && invoice.lines && invoice.lines.data) || []
  for (let i = 0; i < lines.length; i += 1) {
    const fromLine = tagOf(lines[i] && lines[i].metadata)
    if (fromLine) return fromLine
  }
  return null
}

function resolveInvoiceSubscriptionId(invoice) {
  const details = invoice && invoice.parent && invoice.parent.subscription_details
  const fromParent = idOf(details && details.subscription)
  if (fromParent) return fromParent

  const lines = (invoice && invoice.lines && invoice.lines.data) || []
  for (let i = 0; i < lines.length; i += 1) {
    const fromLine = idOf(lines[i] && lines[i].subscription)
    if (fromLine) return fromLine
  }
  return null
}

// `deleted` arrives with whatever status the object last held, so the end of
// the subscription is read from the event type rather than from the payload.
function statusForEvent(eventType, subscription) {
  if (eventType === 'customer.subscription.deleted') return 'canceled'
  return (subscription && subscription.status) || 'incomplete'
}

// Period end moved onto the subscription items in v22; the top-level field is
// kept as the fallback for older payloads.
function periodEndOf(subscription) {
  const items = (subscription && subscription.items && subscription.items.data) || []
  for (let i = 0; i < items.length; i += 1) {
    const end = items[i] && items[i].current_period_end
    if (end) return new Date(end * 1000)
  }
  const top = subscription && subscription.current_period_end
  return top ? new Date(top * 1000) : null
}

// When a cancelled subscription stops. Newer API versions set `cancel_at` from
// the portal instead of `cancel_at_period_end`, so both are read; null means
// the subscription renews.
function cancelAtOf(subscription) {
  if (!subscription) return null
  if (subscription.cancel_at) return new Date(subscription.cancel_at * 1000)
  return subscription.cancel_at_period_end ? periodEndOf(subscription) : null
}

// ── Configuration ────────────────────────────────────────────────────────

const PLANS = {
  monthly: { product: PRODUCT_MONTHLY, priceEnv: 'STRIPE_PRICE_PRO_MONTHLY' },
  annual: { product: PRODUCT_ANNUAL, priceEnv: 'STRIPE_PRICE_PRO_ANNUAL' },
}

function planFor(key) {
  return PLANS[key] || null
}

// Env-driven per-session branding, same pattern as
// mydearfriend-app/backend/services/branding_config.py and freeappai's
// api/checkout.js. One Stripe account holds N uploaded logos; each project's
// env points at its own file id. Every var is optional: unset means the
// session inherits the Dashboard branding.
function brandingSettings() {
  const s = {}
  const name = process.env.STRIPE_BRAND_DISPLAY_NAME
  if (name) s.display_name = name

  const logoFile = process.env.STRIPE_BRAND_LOGO_FILE_ID
  const logoUrl = process.env.STRIPE_BRAND_LOGO_URL
  if (logoFile) s.logo = { type: 'file', file: logoFile }
  else if (logoUrl) s.logo = { type: 'url', url: logoUrl }

  const iconFile = process.env.STRIPE_BRAND_ICON_FILE_ID
  const iconUrl = process.env.STRIPE_BRAND_ICON_URL
  if (iconFile) s.icon = { type: 'file', file: iconFile }
  else if (iconUrl) s.icon = { type: 'url', url: iconUrl }

  const map = {
    background_color: 'STRIPE_BRAND_BG_COLOR',
    button_color: 'STRIPE_BRAND_BUTTON_COLOR',
    font_family: 'STRIPE_BRAND_FONT_FAMILY',
    border_style: 'STRIPE_BRAND_BORDER_STYLE',
  }
  for (const key of Object.keys(map)) {
    const value = process.env[map[key]]
    if (value) s[key] = value
  }
  return Object.keys(s).length ? s : null
}

// Constructed per call, never at module scope: `npm run build` has to stay
// green with no environment file, and a module-scope client would throw while
// Next evaluates the route.
function getStripe() {
  const key = process.env.STRIPE_SECRET_KEY
  if (!key) return null
  const Stripe = require('stripe')
  return new Stripe(key)
}

function isLiveKey() {
  const key = process.env.STRIPE_SECRET_KEY || ''
  return key.startsWith('sk_live_') || key.startsWith('rk_live_')
}

module.exports = {
  PRODUCT_MONTHLY,
  PRODUCT_ANNUAL,
  SUBSCRIPTION_PRODUCTS,
  ENTITLED_STATUSES,
  isProProduct,
  isEntitled,
  idOf,
  resolveSubscriptionProduct,
  resolveInvoiceProduct,
  resolveInvoiceSubscriptionId,
  statusForEvent,
  periodEndOf,
  cancelAtOf,
  planFor,
  brandingSettings,
  getStripe,
  isLiveKey,
}
