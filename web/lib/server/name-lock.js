// A person's full name is a Pro line (owner, 2026-11-02, the termene.ro
// model): a caller without Pro gets the initials and a lock, never the name,
// so the lock holds in the page source and the API answer, not only on
// screen. A person who objected (GDPR art. 21) comes back from the data API
// as { name: null, initials, hidden: true } and keeps only the initials, with
// no lock, Pro or not: there is nothing left to unlock.

const FLAG = 'names-pro'

// Any letter, as identity.initials() in paianjenul-api reads a name.
const WORD = /\p{L}+/gu

function initialsOf(name) {
  const words = String(name || '').match(WORD) || []
  return words.slice(0, 4).map(w => `${w[0].toUpperCase()}.`).join(' ')
}

// personKey stays: it is a keyed hash of name and birth record that cannot be
// turned back into a name, and it lets a free caller follow a person across
// firms without learning who they are. The birth place goes with the name.
function lockPerson(person) {
  if (!person || person.hidden || !person.name) {
    return person && { name: null, ...(person.initials && { initials: person.initials }), role: person.role, hidden: true }
  }
  const { name, birthPlace, ...rest } = person
  return { ...rest, name: null, initials: initialsOf(name), locked: true }
}

// Person search takes a name and answers who it is, so the whole route is
// Pro. These are the data API paths that reach it (persoane is the old name).
const PEOPLE_SEARCH = /^(search\/people|persoane)$/

// A data API answer names people wherever it carries an administrators list:
// one firm in `data` (the card, the public firm record) or many in
// `data.found` (the batch the deep scan reads).
const firmsIn = body => {
  const data = body?.data
  if (!data || typeof data !== 'object') return []
  return Array.isArray(data.found) ? data.found : [data]
}

function carriesNames(body) {
  return firmsIn(body).some(f => f?.administrators?.some(a => a?.name))
}

// The answer as a caller without Pro may read it.
function lockAnswer(body) {
  if (!carriesNames(body)) return body
  const lockFirm = f => (Array.isArray(f?.administrators) ? { ...f, administrators: f.administrators.map(lockPerson) } : f)
  const { data } = body
  return { ...body, data: Array.isArray(data.found) ? { ...data, found: data.found.map(lockFirm) } : lockFirm(data) }
}

// A caller without Pro follows a locked person by key: the person-firms route
// (route.js) takes a firm the person runs and their personKey, reads the name
// from that firm on the server, and answers their firms with the name taken
// out. The key format is identity.person_identity in paianjenul-api.
const CUI = /^\d{1,10}$/
const PERSON_KEY = /^[0-9a-f]{16}$/

function adminByKey(firm, key) {
  return (firm?.administrators || []).find(a => a && !a.hidden && a.name && a.personKey === key) || null
}

// Person search records as a caller without Pro may read them: only the one
// person the key names, never a namesake.
function keyRecords(records, key) {
  return (Array.isArray(records) ? records : []).filter(r => r && !r.hidden && r.personKey === key).map(lockPerson)
}

module.exports = { FLAG, PEOPLE_SEARCH, CUI, PERSON_KEY, initialsOf, lockPerson, carriesNames, lockAnswer, adminByKey, keyRecords }
