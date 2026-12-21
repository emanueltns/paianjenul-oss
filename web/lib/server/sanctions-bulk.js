// Bulk sanctions screening (Pro): a list of CUIs, each firm and its
// administrators matched against the same EU, UN and OFAC index the single
// check reads. The site route and the assistant tool both call in here; the
// plan gate lives with each caller, and nothing here touches the daily
// allowance: bulk screening is not counted against it, so this module takes
// no database at all.
//
// A failed call never reads as clean: a firm whose registry record or any of
// whose names could not be screened is an `error` row, not a clean one.
//
// A `match` accuses a firm, so it never rests on a name: the list entry must
// carry this firm's CUI. Same name with another CUI, or none, is `possible`.
const { companyApi } = require('./upstream')
const { isPlaceholderPerson } = require('../person-roles')

// lookup.js requires this file to register check_sanctions_bulk, so lookup
// is read at call time: a load-time require inside that cycle would get its
// exports before they are assigned.
const lookup = () => require('./lookup')

const MAX_CUIS = 500
// Data-API calls in flight from bulk screening, shared by every request on
// this server: the data API is one threaded process on a 4-core VPS.
const CONCURRENCY = 8
// OMV Petrom lists 14 people; a board past this many says how many names it
// left out instead of reading as fully screened.
const MAX_NAMES_PER_FIRM = 30

const STATUS_LABEL = {
  match: 'Pe listă, CUI confirmat',
  possible: 'Posibilă potrivire',
  clean: 'Fără potrivire',
  not_found: 'Negăsită în registru',
  error: 'Neverificată (eroare)',
}

// A freed slot passes straight to the next caller in line, so a request
// arriving in between cannot push the count past the cap.
let active = 0
const waiting = []
async function limited(fn) {
  if (active < CONCURRENCY) active += 1
  else await new Promise(resolve => waiting.push(resolve))
  try {
    return await fn()
  } finally {
    const next = waiting.shift()
    if (next) next()
    else active -= 1
  }
}

// The pasted text or an array of entries. "RO 14399840", "ro14399840" and
// "14399840" are one firm; repeats are screened once, in first-seen order.
// The CUI rule is lookup's parseCui, which also refuses a 13-digit CNP.
function parseCuiList(input) {
  const parts = Array.isArray(input)
    ? input.map(v => String(v ?? ''))
    : String(input ?? '').replace(/\bRO\s+(?=\d)/gi, 'RO').split(/[\s,;]+/)
  const cuis = []
  const invalid = []
  const seen = new Set()
  for (const raw of parts) {
    const entry = raw.trim()
    if (!entry) continue
    const cui = lookup().parseCui(entry)
    if (!cui) invalid.push(entry.slice(0, 40))
    else if (!seen.has(cui)) {
      seen.add(cui)
      cuis.push(cui)
    }
  }
  return { cuis, invalid }
}

const fold = s => String(s ?? '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\s+/g, ' ').trim()

// The firm first, then each distinct administrator with the role they hold.
function namesOf(company) {
  const names = company.name ? [{ who: company.name, role: null, subject: 'firm' }] : []
  const seen = new Set([fold(company.name)])
  for (const a of company.administrators || []) {
    const key = fold(a.name)
    if (!key || seen.has(key) || isPlaceholderPerson(a.name)) continue
    seen.add(key)
    names.push({ who: a.name, role: a.role || null, subject: 'person' })
  }
  return { names: names.slice(0, MAX_NAMES_PER_FIRM), skipped: Math.max(0, names.length - MAX_NAMES_PER_FIRM) }
}

const scoreText = score => String(score).replace('.', ',')

// The data API sends the Romanian fiscal codes an entry lists as `cuis`; an
// answer without that field cannot confirm a firm. The register gives no CNP
// or birth date for administrators, so a person is never confirmed.
function verdict(match, subject, cui) {
  const listed = Array.isArray(match.cuis) ? match.cuis.map(c => lookup().parseCui(c)).filter(Boolean) : null
  if (subject === 'firm' && listed?.includes(cui)) return { confirmed: true, reason: 'CUI confirmat de listă' }
  if (match.score !== 1) return { confirmed: false, reason: `nume asemănător (scor ${scoreText(match.score)})` }
  if (subject === 'person') return { confirmed: false, reason: 'nume identic, identitate neconfirmată' }
  if (listed?.length) return { confirmed: false, reason: `nume identic, CUI diferit în listă (${listed.join(', ')})` }
  return { confirmed: false, reason: listed ? 'nume identic, lista nu dă CUI' : 'nume identic, CUI neverificat' }
}

async function screenFirm(cui, screen) {
  let company
  try {
    company = await limited(() => companyApi(`company/${cui}`))
  } catch (e) {
    console.error(`bulk sanctions: company ${cui} failed:`, e.message)
    return { cui, status: 'error', hits: [], error: 'Registrul nu a răspuns.' }
  }
  if (!company) return { cui, status: 'not_found', hits: [] }
  const { names, skipped } = namesOf(company)
  const base = { cui, name: company.name, state: company.onrcStatusLabel || null, screened: names.length, skipped }
  let results
  try {
    results = await Promise.all(names.map(n => screen(n.who)))
  } catch (e) {
    console.error(`bulk sanctions: screening ${cui} failed:`, e.message)
    return { ...base, status: 'error', hits: [], error: 'Listele de sancțiuni nu au răspuns.' }
  }
  const hits = names.flatMap((n, i) => (results[i].matches || []).map(m => ({
    who: n.who, role: n.role, subject: n.subject,
    list: m.list, ref: m.ref, program: m.program || null, kind: m.kind,
    entry: m.name, matchedName: m.matchedName || m.name, score: m.score, exact: m.score === 1,
    ...verdict(m, n.subject, cui),
  })))
  const status = hits.some(h => h.confirmed) ? 'match' : hits.length ? 'possible' : 'clean'
  return { ...base, status, hits }
}

// Screens up to MAX_CUIS firms. One name is asked once per batch, so a
// person who runs several of the listed firms costs one lookup.
async function screenCuis(cuis) {
  if (cuis.length > MAX_CUIS) throw new RangeError(`at most ${MAX_CUIS} CUIs per batch`)
  const cache = new Map()
  let index = null
  const screen = name => {
    const key = fold(name)
    if (!cache.has(key)) {
      cache.set(key, limited(() => lookup().screenName(name)).then(data => {
        if (!index) index = { builtAt: data.builtAt || null, lists: data.lists || null }
        return data
      }))
    }
    return cache.get(key)
  }
  const rows = await Promise.all(cuis.map(cui => screenFirm(cui, screen)))
  const totals = Object.fromEntries(Object.keys(STATUS_LABEL).map(s => [s, rows.filter(r => r.status === s).length]))
  return { rows, totals, builtAt: index?.builtAt || null, lists: index?.lists || null, checkedAt: new Date().toISOString() }
}

const firmCount = n => (n === 1 ? '1 firmă' : `${n}${n >= 20 && (n % 100 === 0 || n % 100 >= 20) ? ' de' : ''} firme`)
const TEXT_MAX_FLAGGED = 30

const hitText = h => `${h.subject === 'firm' ? 'firma' : `${h.who}${h.role ? ` (${h.role})` : ''}`}: ${h.entry} (${h.list}${h.program ? `, ${h.program}` : ''}, ref ${h.ref}), ${h.reason}`

const BULK_NOTE = 'O firmă e „pe listă” doar când intrarea de pe listă are CUI-ul ei; un nume identic fără CUI confirmat e o posibilă potrivire, de verificat pe lista oficială. Lipsa unei potriviri nu e o garanție juridică.'

// The short answer an assistant reads: the totals and the flagged firms
// only, never a line per clean firm.
function bulkText(result, invalid = []) {
  const { rows, totals } = result
  const lines = [`Am verificat ${firmCount(rows.length)} și administratorii lor pe listele de sancțiuni UE, ONU și SUA (OFAC).`]
  lines.push(`Pe listă, cu CUI confirmat: ${totals.match}. Posibile potriviri: ${totals.possible}. Fără potrivire: ${totals.clean}.${totals.not_found ? ` Negăsite în registru: ${totals.not_found}.` : ''}${totals.error ? ` Neverificate (eroare): ${totals.error}.` : ''}`)
  const flagged = rows.filter(r => r.status === 'match' || r.status === 'possible')
    .sort((a, b) => (a.status === b.status ? 0 : a.status === 'match' ? -1 : 1))
  for (const r of flagged.slice(0, TEXT_MAX_FLAGGED)) {
    lines.push(`${r.status === 'match' ? 'PE LISTĂ, CUI CONFIRMAT' : 'POSIBILĂ POTRIVIRE'}: ${r.name} (CUI ${r.cui}): ${r.hits.map(hitText).join('; ')}`)
  }
  if (flagged.length > TEXT_MAX_FLAGGED) lines.push(`Încă ${firmCount(flagged.length - TEXT_MAX_FLAGGED)} cu potriviri; lista întreagă e în tabelul de pe paianjenul.ro.`)
  const cuisWith = s => rows.filter(r => r.status === s).map(r => r.cui).join(', ')
  if (totals.not_found) lines.push(`Negăsite în registrul comerțului: ${cuisWith('not_found')}.`)
  if (totals.error) lines.push(`Neverificate acum, din cauza unei erori a sursei: ${cuisWith('error')}. Încearcă din nou pentru ele.`)
  if (invalid.length) lines.push(`Am lăsat deoparte, nu sunt CUI-uri: ${invalid.slice(0, 20).join(', ')}${invalid.length > 20 ? ` și încă ${invalid.length - 20}` : ''}.`)
  const skipped = rows.reduce((n, r) => n + (r.skipped || 0), 0)
  if (skipped) lines.push(`${skipped} administratori nu au fost verificați: verificăm cel mult ${MAX_NAMES_PER_FIRM} de nume pe firmă.`)
  lines.push(BULK_NOTE, `Liste actualizate: ${result.builtAt || 'n/a'}.`)
  return lines.join('\n')
}

// The assistant tool (check_sanctions_bulk), in lookup's { ok, data, text }
// shape. The plan check belongs to the caller. A pasted list is forgiving:
// entries that are not CUIs are named in the answer instead of failing it.
async function checkSanctionsBulk(args = {}) {
  const { cuis, invalid } = parseCuiList(args.cuis)
  if (!cuis.length) return { ok: false, code: 'bad_input', text: 'Dă o listă de CUI-uri (2 până la 10 cifre, cu sau fără RO), separate prin virgulă sau rând nou.' }
  if (cuis.length > MAX_CUIS) return { ok: false, code: 'bad_input', text: `Cel mult ${MAX_CUIS} CUI-uri o dată; lista are ${cuis.length}.` }
  const result = await screenCuis(cuis)
  return { ok: true, data: { ...result, invalid }, text: bulkText(result, invalid) }
}

const TOOL = {
  name: 'check_sanctions_bulk',
  title: 'Verificare sancțiuni în masă (Pro)',
  description: 'Pro plan only. Screen a list of up to 500 Romanian companies, by CUI, and each one\'s administrators against the EU, UN and US (OFAC) consolidated sanctions lists. Use it when the user gives several firms at once (a supplier list, a client portfolio). Returns totals and only the firms with a hit. "On the list, CUI confirmed" only when the list entry carries that firm\'s CUI; a name alone, a different CUI or a person\'s name is a "possible match" with the reason, a lead to confirm on the official list, not a verdict. Does not count toward the daily allowance.',
  inputSchema: {
    type: 'object',
    properties: {
      cuis: {
        type: 'array',
        items: { type: 'string', maxLength: 14 },
        minItems: 1,
        maxItems: MAX_CUIS,
        description: 'CUIs (fiscal codes), with or without RO',
      },
    },
    required: ['cuis'],
  },
  plan: 'pro',
  flag: 'bulk-sanctions',
}

// ── Excel ────────────────────────────────────────────────────────────────

const SHEET_COLUMNS = [
  { header: 'CUI', key: 'cui', width: 12 },
  { header: 'Firmă', key: 'name', width: 36 },
  { header: 'Stare ONRC', key: 'state', width: 18 },
  { header: 'Rezultat', key: 'status', width: 24 },
  { header: 'Nume verificat', key: 'who', width: 30 },
  { header: 'Rol', key: 'role', width: 18 },
  { header: 'Listă', key: 'list', width: 8 },
  { header: 'Program', key: 'program', width: 16 },
  { header: 'Referință', key: 'ref', width: 14 },
  { header: 'Intrare pe listă', key: 'entry', width: 36 },
  { header: 'Nume potrivit', key: 'matchedName', width: 36 },
  { header: 'Scor', key: 'score', width: 7 },
  { header: 'Motiv', key: 'reason', width: 40 },
  { header: 'Liste actualizate', key: 'builtAt', width: 22 },
  { header: 'Verificat la', key: 'checkedAt', width: 22 },
]
const MAX_HITS_PER_ROW = 200

const text = (v, max = 200) => (v === null || v === undefined ? '' : String(v).slice(0, max))

// The file is built from the results the browser already holds, so the
// fields are whitelisted and coerced here: nothing else in a posted row
// reaches the sheet. One line per hit; a firm without hits gets one line.
function sheetRows(rows, { builtAt, checkedAt } = {}) {
  if (!Array.isArray(rows)) return []
  const meta = { builtAt: text(builtAt, 40), checkedAt: text(checkedAt, 40) }
  const out = []
  for (const r of rows.slice(0, MAX_CUIS)) {
    const cui = lookup().parseCui(r?.cui)
    if (!cui || !STATUS_LABEL[r.status]) continue
    const firm = { cui, name: text(r.name), state: text(r.state, 80), status: STATUS_LABEL[r.status], ...meta }
    const hits = Array.isArray(r.hits) ? r.hits.slice(0, MAX_HITS_PER_ROW) : []
    if (!hits.length) {
      out.push(firm)
      continue
    }
    for (const h of hits) {
      const score = Number(h?.score)
      out.push({
        ...firm,
        who: text(h?.who), role: text(h?.role, 80), list: text(h?.list, 10), program: text(h?.program, 80),
        ref: text(h?.ref, 40), entry: text(h?.entry), matchedName: text(h?.matchedName),
        score: Number.isFinite(score) ? score : '', reason: text(h?.reason),
      })
    }
  }
  return out
}

module.exports = {
  MAX_CUIS, CONCURRENCY, MAX_NAMES_PER_FIRM, STATUS_LABEL, SHEET_COLUMNS, TOOL,
  parseCuiList, screenCuis, bulkText, checkSanctionsBulk, sheetRows,
}
