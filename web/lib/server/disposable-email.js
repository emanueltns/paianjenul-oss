// Throwaway mailboxes: an address on one costs nothing and proves nobody, so
// it gets no account. The list is the public disposable-email-domains
// blocklist (CC0), snapshot 0659917 of 2026-12-01. To refresh it, download
// disposable_email_blocklist.conf from
// github.com/disposable-email-domains/disposable-email-domains and rewrite
// disposable-email-domains.json as a sorted array, one domain per line.
//
// Mail alias services (SimpleLogin, addy.io, Apple's relay) are not on it and
// must stay off it: they forward to a real mailbox the person keeps.
const DOMAINS = new Set(require('./disposable-email-domains.json'))
const { featureFlags, switchedOff } = require('./lookup')

// RFC 2606 / RFC 6761 reserved domains and TLDs: never routable mailboxes,
// only used by automated scanners and documentation examples.
const RESERVED_DOMAINS = new Set(['example.com', 'example.net', 'example.org'])
const RESERVED_TLDS = new Set(['example', 'invalid', 'test', 'localhost'])

const FLAG = 'throwaway-email-block'
const REFUSAL = 'Nu acceptăm adrese de email temporare. Folosește adresa ta obișnuită. Dacă e o greșeală, scrie-ne la contact@paianjenul.ro.'
const RESERVED_REFUSAL = 'Te rugăm să folosești o adresă de email reală.'

// A trailing dot is the same domain to a mail server, so it must be the same
// domain here.
function domainOf(email) {
  const value = String(email || '').trim().toLowerCase()
  const at = value.lastIndexOf('@')
  return at === -1 ? '' : value.slice(at + 1).replace(/\.+$/, '')
}

function isReservedTestDomain(email) {
  let domain = domainOf(email)
  if (!domain.includes('.')) return false
  const tld = domain.slice(domain.lastIndexOf('.') + 1)
  if (RESERVED_TLDS.has(tld)) return true
  while (domain.includes('.')) {
    if (RESERVED_DOMAINS.has(domain)) return true
    domain = domain.slice(domain.indexOf('.') + 1)
  }
  return false
}

// A listed domain covers its subdomains: these services hand out addresses on
// any label under their zone. Reserved test domains are refused everywhere
// throwaway mailboxes are.
function isDisposable(email) {
  if (isReservedTestDomain(email)) return true
  let domain = domainOf(email)
  while (domain.includes('.')) {
    if (DOMAINS.has(domain)) return true
    domain = domain.slice(domain.indexOf('.') + 1)
  }
  return false
}

function refusalFor(email) {
  return isReservedTestDomain(email) ? RESERVED_REFUSAL : REFUSAL
}

// An account that ever held a subscription is never locked out: its owner
// paid, and must still reach the billing portal and the invoices.
function everPaid(user) {
  return !!(user && (user.entitled || user.subscriptionId))
}

// The switch is read only for a listed address, so an ordinary account costs
// no call. Unreadable switches keep the block on: a data server outage must
// not open the door.
async function locksOut(user) {
  if (!user || !isDisposable(user.email) || everPaid(user)) return false
  return !switchedOff(await featureFlags(), FLAG)
}

// Asked at every door that takes a new address: the two sign-in forms, the
// newsletter and offer form, and the feedback form when an email is provided.
async function refuses(db, email) {
  if (!isDisposable(email)) return false
  const account = await db.collection('users').findOne({ email })
  const refused = await locksOut(account || { email })
  // The domain alone, never the address: enough to count refusals and to spot
  // a real provider listed by mistake.
  if (refused) {
    const label = isReservedTestDomain(email) ? 'Reserved test domain' : 'Throwaway mailbox'
    console.log(`${label} refused, domain:`, domainOf(email))
  }
  return refused
}

// Used on doors where a real person may still need a throwaway mailbox
// (GDPR requests), so only non-routable RFC 2606/6761 test domains are
// refused. Shares the same kill-switch and zero-cost fast path.
async function refusesReserved(email) {
  if (!isReservedTestDomain(email)) return false
  const refused = !switchedOff(await featureFlags(), FLAG)
  if (refused) console.log('Reserved test domain refused, domain:', domainOf(email))
  return refused
}

module.exports = { FLAG, REFUSAL, RESERVED_REFUSAL, isReservedTestDomain, isDisposable, refusalFor, locksOut, refuses, refusesReserved }
