// Which registry entries are worth following when the network grows.
// Shared by the investigate page (import) and the assistant tools (require).
//
// Measured on the ONRC representatives file, 2026-10-25: of the 3,286 entries
// that sit on 30 or more firms, about 2,400 are court-appointed liquidators or
// judicial administrators and 760 are "reprezentant al persoanei juridice"
// (the person sent by a company that administers others). Following them
// links firms that only share a liquidator or a corporate administrator, so a
// deep scan can leave them out. Plain administrators are only 120 of those
// hubs and stay in.
//
// Exact values only: a /reprezentant/ match would also drop "administrator si
// reprezentant" (18.5k real managers), the 2026-08-26 regression.
const PROXY_ROLES = new Set([
  'reprezentant al persoanei juridice',
  'reprezentant administrator persoana juridica',
  'lichidator',
  'lichidator provizoriu',
  'lichidator judiciar',
  'lichidator judiciar provizoriu',
  'administrator judiciar',
  'administrator judiciar provizoriu',
  'administrator concordatar',
])

// The register fills the name column with these when a legal-entity
// administrator named nobody; "FARA REPREZENTANT" alone is on ~37,900 rows.
// They are not people, and expanding one pulls in thousands of unrelated firms.
const PLACEHOLDER_NAMES = new Set(['fara reprezentant', 'lipsa nume reprezentant', 'nu are'])

const fold = (s) => String(s ?? '').normalize('NFKD').replace(/[̀-ͯ]/g, '')
  .toLowerCase().replace(/\s+/g, ' ').trim()

const isProxyRole = (role) => PROXY_ROLES.has(fold(role))

const isPlaceholderPerson = (name) => {
  const n = fold(name)
  return PLACEHOLDER_NAMES.has(n) || !/\p{L}{2}/u.test(n)
}

// A person who objected (GDPR art. 21) comes from the API as
// { name: null, initials, hidden: true }, with no personKey. Each firm draws
// its own node for them, so the graph never links one objector across firms.
const hiddenPersonId = (cui, index) => `person-h-${cui}-${index}`

// The label of a node or an administrator row: the name, or for an objector
// the initials, which are all they keep for every viewer, Pro included.
const shownName = (p) => p?.name || p?.initials || ''

// The words next to a locked person's initials (lib/server/name-lock.js), on
// the board, the card and the public firm page alike.
const LOCKED_HINT = 'Numele complet este disponibil în Pro'

module.exports = { isProxyRole, isPlaceholderPerson, hiddenPersonId, shownName, LOCKED_HINT }
