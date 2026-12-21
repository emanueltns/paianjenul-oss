// A firm's month-by-month history (the data server's /company/<cui>/history)
// as the short Romanian text an assistant reads out, for the company_history
// tool. Only fields the data server compared for a month are named, so a month
// with nothing compared beyond the people and the state never reads as a firm
// where nothing at all changed. A person hidden on request (GDPR) arrives with
// initials instead of a name and is read out by them, as the card shows one.
const SITE = 'https://www.paianjenul.ro'

const MONTH_NAMES = ['ianuarie', 'februarie', 'martie', 'aprilie', 'mai', 'iunie', 'iulie',
  'august', 'septembrie', 'octombrie', 'noiembrie', 'decembrie']
const FIELD_NAMES = {
  administrators: 'administratori', status: 'stare', name: 'denumire',
  address: 'sediu', caen: 'CAEN', legalForm: 'formă juridică',
}
const CHANGED_FIELD = { status: 'Starea', name: 'Denumirea', address: 'Sediul', caen: 'CAEN-ul principal', legalForm: 'Forma juridică' }

const roDay = d => (d ? d.split('-').reverse().join('.') : 'n/a')

function monthLabel(month) {
  const [year, m] = String(month).split('-')
  const name = MONTH_NAMES[Number(m) - 1]
  return name ? `${name} ${year}` : String(month)
}

function listText(items) {
  return items.length > 1 ? `${items.slice(0, -1).join(', ')} și ${items[items.length - 1]}` : items.join('')
}

const quoted = v => (v ? `„${v}”` : 'necompletat')

function changeText(c) {
  if (c.field === 'registry') return c.change === 'appeared' ? 'apare pentru prima dată în registru' : 'nu mai apare în registru'
  if (c.field === 'administrators') {
    const who = c.hidden ? (c.initials || 'o persoană ascunsă la cerere') : c.name
    if (c.change === 'added') return `intră ${who} (${c.role})`
    if (c.change === 'removed') return `iese ${who} (${c.role})`
    return `${who} trece din ${c.from} în ${c.to}`
  }
  return `${CHANGED_FIELD[c.field] || c.field} se schimbă din ${quoted(c.from)} în ${quoted(c.to)}`
}

function monthText(m) {
  const when = m.current ? `date ONRC din ${roDay(m.asOf)}, luna curentă` : `date ONRC din ${roDay(m.asOf)}`
  const head = `${monthLabel(m.month)} (${when})`
  if (m.baseline) return `${head}: prima lună din istoric, punctul de pornire.`
  if (!m.changes.length) {
    if (!m.compared.length) return `${head}: nu am putut compara această lună cu cea anterioară.`
    return `${head}: nicio schimbare la ${listText(m.compared.map(f => FIELD_NAMES[f] || f))}.`
  }
  return `${head}: ${m.changes.map(changeText).join('; ')}.`
}

// Compared on fewer than all six fields: not the first month, and not one
// where the firm enters or leaves the register.
function isPartial(m) {
  return !m.baseline && !m.compared.includes('registry') && m.compared.length < Object.keys(FIELD_NAMES).length
}

function historyText(data) {
  const months = data?.months || []
  if (!months.length) return `Nu am istoric lunar pentru CUI ${data?.cui}.`
  return [
    `${data.name} (CUI ${data.cui}): ce s-a schimbat în registrul comerțului, lună de lună, cea mai recentă prima.`,
    ...months.map(m => `- ${monthText(m)}`),
    months.some(isPartial) ? 'O lună se compară cu cea anterioară doar pe ce au păstrat amândouă; la lunile fără schimbări scrie ce am comparat.' : null,
    `Sursa: registrul comerțului (ONRC), arhiva lunară paianjenul.ro. Fișa completă: ${SITE}/investigate?cui=${data.cui}`,
  ].filter(Boolean).join('\n')
}

module.exports = { historyText, monthText, changeText, monthLabel, isPartial }
