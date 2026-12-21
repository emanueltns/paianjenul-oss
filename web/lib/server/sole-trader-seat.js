// A sole trader (PFA, II, IF; older rows say PF or AF) is a person, and the seat is
// often their home. In a village the locality next to the full name finds the
// house, so only the county leaves this site (owner, 2026-11-12; decision D4
// kept the locality and dropped only the street). The cut is made where the
// data enters, companyApi and the API proxy, so the page, the lists, the
// exports, the report and the assistant tools cannot differ.

// The legal form decides, and the words written out in the name count beside
// it. A bare II or IF at the end of a name is also a numeral or a word, so it
// decides only for a row that has no legal form. The long forms match
// mid-name, since ONRC may append RADIAT.
const SOLE_TRADER_FORMS = new Set(['PF', 'PFA', 'II', 'IF', 'AF'])
const SOLE_TRADER_WORDS = /PERSOANA FIZICA AUTORIZATA|INTREPRINDERE (INDIVIDUALA|FAMILIALA)/
const SOLE_TRADER_SUFFIX = /(^|[\s-])(PFA|P\.F\.A\.?|II|I\.I\.?|IF|I\.F\.?)$/
const upperAscii = s => (s || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toUpperCase().trim()

function isSoleTrader(company) {
  const form = upperAscii(company.legalForm)
  const name = upperAscii(company.name)
  if (SOLE_TRADER_FORMS.has(form) || SOLE_TRADER_WORDS.test(form) || SOLE_TRADER_WORDS.test(name)) return true
  return !form && SOLE_TRADER_SUFFIX.test(name)
}

// The coordinates are the centre of the locality, so they go with it.
const PLACE_KEYS = ['street', 'locality', 'lat', 'lng', 'geoPrecision']
const carriesSeat = firm => firm.address != null || PLACE_KEYS.some(k => firm[k] != null)

function countyOnly(firm) {
  const out = { ...firm }
  for (const k of PLACE_KEYS) if (k in out) out[k] = null
  if ('address' in out) out.address = firm.county || null
  return out
}

// The monthly history of a firm quotes the old and the new seat in full.
function withoutSeatChanges(history) {
  return {
    ...history,
    months: history.months.map(m => (m && typeof m === 'object' ? {
      ...m,
      ...(Array.isArray(m.compared) && { compared: m.compared.filter(f => f !== 'address') }),
      ...(Array.isArray(m.changes) && { changes: m.changes.filter(c => c?.field !== 'address') }),
    } : m)),
  }
}

// Any data API answer as it may leave the site: one firm, a list of rows, a
// batch, a firm's history, or firms nested in another answer. An answer with
// no sole trader in it comes back as the same object.
function countyOnlyAnswer(value) {
  if (Array.isArray(value)) {
    let changed = false
    const out = value.map(v => {
      const r = countyOnlyAnswer(v)
      if (r !== v) changed = true
      return r
    })
    return changed ? out : value
  }
  if (!value || typeof value !== 'object') return value
  let out = value
  const history = Array.isArray(value.months)
  if ((history || carriesSeat(value)) && isSoleTrader(value)) {
    out = history ? withoutSeatChanges(countyOnly(value)) : countyOnly(value)
  }
  for (const [key, child] of Object.entries(out)) {
    if (!child || typeof child !== 'object') continue
    const r = countyOnlyAnswer(child)
    if (r === child) continue
    if (out === value) out = { ...value }
    out[key] = r
  }
  return out
}

module.exports = { isSoleTrader, countyOnly, countyOnlyAnswer }
