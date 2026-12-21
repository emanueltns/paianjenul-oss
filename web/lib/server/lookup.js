// The assistant tools: what Claude, ChatGPT and the CLI can ask, what each
// answer costs, and the text the model reads back. /mcp and /api/v1 are thin
// callers of run(); nothing here knows which one called.
//
// The quota counts distinct companies per Romanian day, not calls: models ask
// about the same firm several times in one chat, and that must cost 1.
const crypto = require('crypto')
const { companyApi, viesCheck, UpstreamError } = require('./upstream')
const satellite = require('../hq-satellite')
const { isPlaceholderPerson, isProxyRole } = require('../person-roles')
const limits = require('./plan-limits')
const nameLock = require('./name-lock')
const { isSoleTrader } = require('./sole-trader-seat')

const { FREE_DAILY, PRO_DAILY, dailyLimit } = limits
const USAGE_TTL_DAYS = 40
const SITE = 'https://www.paianjenul.ro'
const PLANS_URL = `${SITE}/pro`
const ADV_SORTS = ['turnover', 'employees', 'profit', 'name']

let indexesEnsured = false
async function ensureIndexes(db) {
  if (indexesEnsured) return
  await db.collection('lookup_usage').createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }).catch(() => {})
  indexesEnsured = true
}

function bucharestDay(now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Bucharest', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now)
}

function usageId(user) {
  return `${user.id}:${bucharestDay()}`
}

async function usageToday(db, user) {
  const doc = await db.collection('lookup_usage').findOne({ _id: usageId(user) })
  return { used: doc?.count || 0, limit: dailyLimit(user), cuis: doc?.cuis || [] }
}

// True when this CUI may be answered: already counted today, or added now
// under the cap. One conditional update, so parallel calls cannot overshoot.
async function chargeLookup(db, user, cui) {
  const col = db.collection('lookup_usage')
  const _id = usageId(user)
  const limit = dailyLimit(user)
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await col.updateOne(
        { _id, cuis: { $ne: cui }, count: { $lt: limit } },
        {
          $addToSet: { cuis: cui },
          $inc: { count: 1 },
          $setOnInsert: { userId: user.id, expiresAt: new Date(Date.now() + USAGE_TTL_DAYS * 86400_000) },
        },
        { upsert: true }
      )
      if (res.modifiedCount || res.upsertedCount) return true
    } catch (e) {
      if (e.code !== 11000) throw e
    }
    // The filter missed an existing document: either the CUI is already in
    // it, the cap is reached, or a parallel insert won the race (retry).
    const doc = await col.findOne({ _id })
    if (doc?.cuis?.includes(cui)) return true
    if (doc && doc.count >= limit) return false
  }
  return false
}

// ── Argument checks ──────────────────────────────────────────────────────

// The 10-digit cap is load-bearing beyond argument hygiene: it is what keeps
// a 13-digit CNP from ever being an accepted lookup key, so get_company,
// get_financials, check_vat, check_sanctions and get_satellite_view cannot be
// pointed at a sole trader filed under one. Widening it would leak their id.
function parseCui(v) {
  const s = String(v ?? '').trim().replace(/^ro/i, '').replace(/\s+/g, '')
  return /^\d{2,10}$/.test(s) ? Number(s) : null
}

// ── Personal ids ─────────────────────────────────────────────────────────
// ONRC files ~122k sole traders (form PF) under their 13-digit CNP instead
// of a CUI. A CNP is a personal id, so it never leaves this module: the row
// keeps its name, county, status and figures and loses only the id. Same
// rule as app/investigate/page.js, which prints 'CNP ascuns' for these.
//
// Masking is by KEY, never by value shape: a turnover in lei runs to 11-13
// digits too, so a value-matching scrub would blank real figures.
const CUI_HIDDEN = 'CNP ascuns'
const isPersonalId = cui => String(cui ?? '').length > 10

// Drops the id and marks why, so a null is not read as missing upstream data.
// Rows with a real CUI are returned untouched.
const maskCui = (row, key = 'cui') =>
  (row && isPersonalId(row[key]) ? { ...row, [key]: null, cuiHidden: true } : row)

// Label for the text the model reads, derived from the already-masked row so
// the prose and the JSON cannot disagree about the same row.
const cuiText = (row, key = 'cui') => (row?.cuiHidden ? CUI_HIDDEN : `CUI ${row[key]}`)

// Birth locality is shown only to tell namesakes apart (privacy notice, 7b):
// a row keeps it only when another row in the same answer has the same name
// and is a different person. The data server lists one person once per role,
// so two rows with one name and one personKey are not namesakes.
const nameWords = n => plain(n).split(/[^a-z0-9]+/).filter(Boolean).sort().join(' ')

function namesakeBirthPlaces(rows) {
  const people = new Map()
  rows.forEach((r, i) => {
    const n = nameWords(r.name)
    if (!people.has(n)) people.set(n, new Set())
    people.get(n).add(r.personKey || r.birthPlace || `#${i}`)
  })
  return rows.map(r => {
    if (!('birthPlace' in r) || people.get(nameWords(r.name)).size > 1) return r
    const { birthPlace, ...rest } = r
    return rest
  })
}

// The card route may still carry an objecting administrator's name next to
// hidden: true; assistants and API keys get only the initials and the role.
function withoutHiddenNames(company) {
  if (!company?.administrators?.some(a => a.hidden)) return company
  return {
    ...company,
    administrators: company.administrators.map(a => (a.hidden ? { name: null, ...(a.initials && { initials: a.initials }), role: a.role, hidden: true } : a)),
  }
}

function intArg(v, min, max) {
  if (v === undefined || v === null || v === '') return undefined
  const n = Number(v)
  if (!Number.isInteger(n) || n < min || n > max) return null
  return n
}

// ── Text the model reads ─────────────────────────────────────────────────

const nf = new Intl.NumberFormat('ro-RO')
const lei = v => (v === null || v === undefined ? 'n/a' : `${nf.format(v)} lei`)
const companyUrl = cui => `${SITE}/investigate?cui=${cui}`

function limitText(limit) {
  return `Ai folosit cele ${limit} verificări de firme incluse azi. Limita se resetează la miezul nopții (ora României). Planurile sunt descrise pe ${PLANS_URL}`
}

const roDay = d => (d ? d.split('-').reverse().join('.') : 'n/a')

// CC BY 4.0 asks for the source, the licence and a note that the data was
// changed: ONRC open data and the Ministry of Finance statements (data.gov.ro).
const SOURCE_LINE = 'Sursa: Oficiul Național al Registrului Comerțului (data.gov.ro, licență CC BY 4.0) și Ministerul Finanțelor (situații financiare, CC BY 4.0); date prelucrate de paianjenul.ro. Despre persoanele afișate: https://www.paianjenul.ro/date-publice'

// The data server's feature switches (paianjenul-api/flags.py). The server
// enforces them; here they only keep a switched-off feature out of the tool
// list and the spoken answer. Unreadable switches change nothing, because
// every gated call goes through that same server; names-pro is the exception
// and locks when unreadable (name-lock.js).
// no-store: a server page with `revalidate` would otherwise keep this read in
// the Next data cache for that long, and a switch turned off would not reach
// the page (/firma, 2026-11-03).
const FLAGS_TTL_MS = 15_000
let flagsSeen = { at: 0, values: null }

async function featureFlags() {
  if (Date.now() - flagsSeen.at < FLAGS_TTL_MS) return flagsSeen.values
  let values = null
  try { values = await companyApi('flags', { cache: 'no-store' }) } catch {}
  flagsSeen = { at: Date.now(), values }
  return values
}

const forgetFeatureFlags = () => { flagsSeen = { at: 0, values: null } }
const switchedOff = (flags, name) => flags?.[name] === false

// A caller without Pro reads people as initials while names-pro is on or
// unreadable, as the site's proxy does (pro-gate.seesNames).
const namesOn = async () => !switchedOff(await featureFlags(), nameLock.FLAG)
const namesLocked = async (user) => !user?.entitled && (await namesOn())
const NAMES_PRO_LINE = `Numele complete ale persoanelor sunt incluse în Pro: ${PLANS_URL}`

// One spoken sentence from ANAF's register of VAT payers (the data server's
// /company/<cui>/fiscal object). Inactive goes first: it is the warning.
function fiscalText(f) {
  if (!f) return null
  if (!f.found) return 'ANAF: codul fiscal nu apare în registrul plătitorilor.'
  const parts = [
    f.inactive ? `INACTIVĂ FISCAL din ${roDay(f.inactiveSince)}` : 'nu e inactivă fiscal',
    f.vatRegistered ? `plătitoare de TVA din ${roDay(f.vatSince)}${f.vatOnCollection ? ', cu TVA la încasare' : ''}`
      : f.vatUntil ? `nu mai e plătitoare de TVA (anulat la ${roDay(f.vatUntil)})` : 'nu e plătitoare de TVA',
    f.eFactura ? `înscrisă în RO e-Factura din ${roDay(f.eFacturaSince)}` : 'neînscrisă în RO e-Factura',
  ]
  return `ANAF (verificat ${roDay(f.checkedAt)}): ${parts.join('; ')}.`
}

function companyText(c) {
  const lines = [
    `${c.name} (CUI ${c.cui})`,
    `Stare: ${c.onrcStatusLabel || 'n/a'} · Formă: ${c.legalForm || 'n/a'}${c.caenCode ? ` · CAEN ${c.caenCode}` : ''}`,
    c.address ? `Sediu: ${c.address}` : null,
    `Înregistrare: ${c.reg || 'n/a'}${c.registrationDate ? `, din ${c.registrationDate}` : ''}`,
  ]
  if (c.administrators?.length) {
    lines.push(`Administratori: ${c.administrators.map(a => (a.hidden || a.locked
      ? `${a.initials || 'ascuns la cerere'} (${a.role})`
      : `${a.name}${a.birthPlace ? `, născut(ă) în ${a.birthPlace}` : ''} (${a.role})`)).join('; ')}`)
    if (c.administrators.some(a => a.locked)) lines.push(NAMES_PRO_LINE)
  }
  if (c.euBranches?.length) {
    lines.push(`Sucursale în alte state UE: ${c.euBranches.map(b => (b.euid ? `${b.country} (EUID ${b.euid})` : b.country)).join('; ')}`)
  }
  if (c.fiscal) lines.push(fiscalText(c.fiscal))
  lines.push(`${SOURCE_LINE} Fișa completă: ${companyUrl(c.cui)}`)
  return lines.filter(Boolean).join('\n')
}

// Read by indicator NAME, not code: the statement forms differ (on the IFN
// form I13 is provisions and I20 the profit), so codes alone report nonsense
// for banks, leasing and insurance firms.
const plain = t => String(t || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim()

function byName(year, pattern) {
  const hit = (year.indicators || []).find(i => pattern.test(plain(i.name)))
  return hit ? hit.value : null
}

function summarizeYear(y) {
  const profit = byName(y, /^profit(ul)? net/)
  const loss = byName(y, /^pierdere(a)? neta/)
  const net = profit === null && loss === null ? byName(y, /pierdere aferent.*exercitiului/) : (profit || 0) - (loss || 0)
  return {
    year: y.year,
    turnover: byName(y, /cifra de afaceri/),
    netResult: net,
    employees: byName(y, /salariati/),
    debts: byName(y, /^datorii/),
    equity: byName(y, /^capitaluri/),
  }
}

function financialsText(name, cui, years) {
  if (!years.length) return `${name || `CUI ${cui}`}: nu există bilanțuri publicate în datele noastre.`
  const rows = years.map(y =>
    `${y.year}: cifră de afaceri ${lei(y.turnover)}, rezultat net ${lei(y.netResult)}, angajați ${y.employees ?? 'n/a'}, datorii ${lei(y.debts)}, capitaluri ${lei(y.equity)}`)
  return [`${name || ''} (CUI ${cui}), bilanțuri depuse la ANAF:`, ...rows, `Detalii: ${companyUrl(cui)}`].join('\n')
}

// ── Tools ────────────────────────────────────────────────────────────────

const TOOLS = [
  {
    name: 'search_companies',
    title: 'Caută firme',
    description: 'Search Romanian companies by name or CUI (fiscal code) in the national trade register. Returns up to 10 matches with CUI, county and status. Free, does not use the daily lookup allowance. Finds the CUI when only a name is known.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Company name, part of it, or a CUI', minLength: 2, maxLength: 120 },
        limit: { type: 'integer', minimum: 1, maximum: 10, default: 5 },
      },
      required: ['query'],
    },
    plan: 'free',
  },
  {
    name: 'get_company',
    title: 'Fișa firmei',
    description: 'Registry profile of one Romanian company by CUI: legal name, status (active, dissolved, insolvent), legal form, CAEN activity code, registered address (for a sole trader, PFA, II or IF, the county only), registration number and date, administrators (and the members of a family enterprise), its branches in other EU states, and its ANAF fiscal status (VAT payer, fiscally inactive, VAT on collection, RO e-Factura). The first step when checking a Romanian company before a contract, payment or partnership. Counts as one company toward the daily allowance (the same CUI again the same day is free).',
    inputSchema: {
      type: 'object',
      properties: { cui: { type: 'string', description: 'CUI / fiscal code, with or without the RO prefix', maxLength: 14 } },
      required: ['cui'],
    },
    plan: 'free',
  },
  {
    name: 'get_financials',
    title: 'Bilanțuri',
    description: 'Yearly financial statements of one Romanian company by CUI, as filed with ANAF: turnover, net result, employees, debts and equity per year, newest first. Counts toward the daily allowance as the same company as get_company.',
    inputSchema: {
      type: 'object',
      properties: {
        cui: { type: 'string', description: 'CUI / fiscal code', maxLength: 14 },
        years: { type: 'integer', minimum: 1, maximum: 6, default: 3, description: 'How many recent years' },
      },
      required: ['cui'],
    },
    plan: 'free',
  },
  {
    name: 'get_court_cases',
    title: 'Dosare în instanță',
    flag: 'court-cases',
    description: 'Court cases of one Romanian company by CUI, from the Ministry of Justice portal (portal.just.ro): how many cases it is a party to, how many have a hearing coming up, whether it sues or is sued, and the newest cases with court, subject, its role and the next hearing or last ruling. Use it when the user asks whether a firm has lawsuits, litigation, insolvency or court cases. Counts toward the daily allowance as the same company as get_company.',
    inputSchema: {
      type: 'object',
      properties: {
        cui: { type: 'string', description: 'CUI / fiscal code', maxLength: 14 },
        limit: { type: 'integer', minimum: 1, maximum: 10, default: 5, description: 'How many cases to list' },
      },
      required: ['cui'],
    },
    plan: 'free',
  },
  {
    name: 'get_risk_analysis',
    title: 'Analiza de risc',
    flag: 'risk-v2',
    description: 'Risk analysis of one Romanian company by CUI, the same one the company page shows: the trade register state (insolvency, dissolution, liquidation), whether ANAF declared it fiscally inactive, an insolvency case with a hearing ahead where it is the debtor, and its latest balance sheet compared with the firms of the same CAEN code (losses, debts, receivables and equity among the worst 5%, a turnover drop, missing filings). Answers a level (high, moderate, low, incomplete, no signals), the reasons and the peer group. Use it when the user asks whether a firm is risky, safe to work with or to be paid by, or close to insolvency. Counts toward the daily allowance as the same company as get_company.',
    inputSchema: {
      type: 'object',
      properties: { cui: { type: 'string', description: 'CUI / fiscal code', maxLength: 14 } },
      required: ['cui'],
    },
    plan: 'free',
  },
  {
    name: 'get_public_contracts',
    title: 'Contracte publice',
    flag: 'public-contracts',
    description: 'Public procurement contracts one Romanian company won in SEAP (e-licitatie.ro), by CUI: how many, their total value in RON, how many were won in a consortium, the authorities that paid the most, and the newest contracts with authority, subject and value. Use it when the user asks whether a firm works for the state, wins tenders or public contracts, or who its public clients are. Counts toward the daily allowance as the same company as get_company.',
    inputSchema: {
      type: 'object',
      properties: {
        cui: { type: 'string', description: 'CUI / fiscal code', maxLength: 14 },
        limit: { type: 'integer', minimum: 1, maximum: 10, default: 5, description: 'How many recent contracts to list' },
      },
      required: ['cui'],
    },
    plan: 'free',
  },
  {
    name: 'check_vat',
    title: 'Verificare TVA (ANAF + VIES)',
    description: 'Whether a Romanian CUI is a VAT payer: ANAF\'s register (VAT payer since when, VAT on collection, whether ANAF declared the firm fiscally inactive, RO e-Factura registration), free. Pro adds a live check in the EU VIES service for intra-community VAT. Does not use the daily allowance.',
    inputSchema: {
      type: 'object',
      properties: { cui: { type: 'string', description: 'CUI / fiscal code', maxLength: 14 } },
      required: ['cui'],
    },
    plan: 'free',
  },
  {
    name: 'check_sanctions',
    title: 'Verificare sancțiuni',
    description: 'Screen a Romanian company and its administrators against the EU, UN and US (OFAC) consolidated sanctions lists, by CUI. Or screen one name (person or entity) with `name`. Matching is by name only, so a hit is a possible match to confirm on the official list, not a verdict. Part of a supplier or partner check (due diligence, KYB). Counts toward the daily allowance (by CUI, or once per name).',
    inputSchema: {
      type: 'object',
      properties: {
        cui: { type: 'string', description: 'CUI of a Romanian company: screens the company and its administrators', maxLength: 14 },
        name: { type: 'string', description: 'Or a single name to screen (person or organisation)', minLength: 3, maxLength: 120 },
      },
    },
    plan: 'free',
  },
  {
    name: 'get_connections',
    title: 'Conexiuni prin administratori',
    description: 'For one Romanian company (by CUI), list the other companies its administrators and legal representatives also run, from the trade register. Persons are matched by name and birth record, so namesakes are not merged. Set skipProxies when the user wants the network without representatives or liquidators. Counts as one company toward the daily allowance (same as get_company).',
    inputSchema: {
      type: 'object',
      properties: {
        cui: { type: 'string', description: 'CUI / fiscal code', maxLength: 14 },
        skipProxies: { type: 'boolean', default: false, description: 'Leave out legal-entity representatives, liquidators and judicial administrators, and every firm where a person holds only such a role. They sit on hundreds of unrelated firms each.' },
      },
      required: ['cui'],
    },
    plan: 'free',
  },
  {
    name: 'search_person',
    title: 'Firmele unei persoane (registrul comerțului)',
    description: 'Which Romanian companies does a person run? Companies in which a named person is a registered administrator, legal representative or family-enterprise member, from the ONRC public trade register. Needs a full name (first name and surname). Returns no contact details, addresses or birth dates; birth locality is shown only to tell namesakes apart. Counts as one lookup toward the daily allowance.',
    inputSchema: {
      type: 'object',
      properties: { name: { type: 'string', description: 'Full name, e.g. "Ion Popescu"', minLength: 5, maxLength: 80 } },
      required: ['name'],
    },
    plan: 'free',
  },
  {
    name: 'get_satellite_view',
    title: 'Sediul din satelit (Pro)',
    description: 'Pro plan only. Satellite image of the locality where a Romanian company has its registered office, by CUI. The registry geolocates offices to the locality, not the building, so the image shows the town or district. Not available for a sole trader (PFA, II, IF), whose seat is given as the county only. Imagery: Sentinel-2 cloudless 2017 (EOX, CC BY 4.0).',
    inputSchema: {
      type: 'object',
      properties: { cui: { type: 'string', description: 'CUI / fiscal code', maxLength: 14 } },
      required: ['cui'],
    },
    plan: 'pro',
  },
  {
    name: 'list_companies',
    title: 'Lista firmelor după județ și activitate (Pro)',
    description: 'Pro plan only. Every live Romanian company in a county authorised for a CAEN activity code or prefix, from the trade register, including micro companies that file no public statements (unlike advanced_search, which ranks only statement filers by figures). Example: all hairdressers (CAEN 9602) in Vaslui. Returns name, CUI, locality, legal form, status, authorised codes, and the main activity where a statement names it. Paginated by 50.',
    inputSchema: {
      type: 'object',
      properties: {
        caen: { type: 'string', description: 'CAEN code or prefix, 2 to 4 digits (Rev.2 or Rev.3), e.g. 9602, 5610, 62', pattern: '^\\d{2,4}$' },
        county: { type: 'string', description: 'County in Romanian, e.g. Cluj, Timiș, București. Omit for the whole country.', maxLength: 40 },
        includeInactive: { type: 'boolean', default: false, description: 'Also list suspended, dissolved or insolvent firms (deregistered ones are never listed)' },
        limit: { type: 'integer', minimum: 1, maximum: 50, default: 50 },
        offset: { type: 'integer', minimum: 0, maximum: 100000, default: 0 },
      },
      required: ['caen'],
    },
    plan: 'pro',
  },
  {
    name: 'get_person_portfolio',
    title: 'Firmele unei persoane, cu cifrele lor (Pro)',
    description: 'Pro plan only. For a person registered as administrator or legal representative, every company they hold a role in, with each company\'s latest filed turnover, net result and employees, and the totals across them. These are the companies\' results, not the person\'s income. Pass `cui` of one of their companies to pick the right person among namesakes. Counts once toward the daily allowance.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Full name, e.g. "Ion Popescu"', minLength: 5, maxLength: 80 },
        cui: { type: 'string', description: 'Optional CUI of a company this person runs, to tell namesakes apart', maxLength: 14 },
      },
      required: ['name'],
    },
    plan: 'pro',
  },
  {
    name: 'search_ngos',
    title: 'Caută ONG-uri',
    flag: 'ngos',
    description: 'Search Romanian NGOs (ONG): associations, foundations, federations and unions, by name, CUI or county. NGOs are kept apart from companies: this reads the Ministry of Justice national NGO register joined with the yearly statements NGOs file at ANAF. Returns up to 10 matches with kind, county, register state (struck off, dissolved, in liquidation), public-utility status, purpose and, when filed, the latest income, expenses, result and staff. With only a county it lists that county\'s biggest NGOs by income. Use it when the user asks about an association, foundation, NGO, ONG, sports club, federation or union. Free, does not use the daily lookup allowance.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'NGO name, part of it, or its CUI', maxLength: 120 },
        county: { type: 'string', description: 'County (județ), e.g. Cluj or București', maxLength: 40 },
        limit: { type: 'integer', minimum: 1, maximum: 10, default: 5 },
      },
    },
    plan: 'free',
  },
  {
    name: 'advanced_search',
    title: 'Explorare avansată (Pro)',
    description: 'Pro plan only. Rank Romanian companies by turnover, employees or profit with filters: county, CAEN activity code prefix, minimum and maximum turnover (lei) and employees, for a financial year. Examples: IT companies (CAEN 62) in Cluj with at least 50 employees; firms with a big turnover but few staff, such as at most 4 employees and at least 100 million lei (maxEmployees 4, minTurnover 100000000).',
    inputSchema: {
      type: 'object',
      properties: {
        county: { type: 'string', description: 'County name in Romanian, e.g. Cluj, Timiș, București', maxLength: 40 },
        caen: { type: 'string', description: 'CAEN code or prefix, 1 to 4 digits, e.g. 62 for IT', pattern: '^\\d{1,4}$' },
        minTurnover: { type: 'integer', minimum: 0 },
        maxTurnover: { type: 'integer', minimum: 0 },
        minEmployees: { type: 'integer', minimum: 0 },
        maxEmployees: { type: 'integer', minimum: 0 },
        year: { type: 'integer', minimum: 2019, maximum: 2030, description: 'Financial year; default is the newest' },
        sort: { type: 'string', enum: ADV_SORTS, default: 'turnover' },
        limit: { type: 'integer', minimum: 1, maximum: 50, default: 20 },
        offset: { type: 'integer', minimum: 0, maximum: 5000, default: 0 },
      },
    },
    plan: 'pro',
  },
]

const fail = (code, text) => ({ ok: false, code, text })

async function searchCompanies(args) {
  const q = String(args.query ?? '').trim()
  if (q.length < 2 || q.length > 120) return fail('bad_input', 'Scrie cel puțin 2 caractere din numele firmei sau CUI-ul.')
  const limit = intArg(args.limit, 1, 10) ?? 5
  if (limit === null) return fail('bad_input', 'limit trebuie să fie între 1 și 10.')
  // An all-digit query longer than a CUI is a personal id. Upstream matches it
  // against the sole traders filed under a CNP and answers with that person's
  // name, so passing it on would make search a CNP-to-name oracle, which
  // masking the reply does not close: the caller already holds the number.
  if (/^\d{11,}$/.test(q.replace(/^ro/i, '').replace(/\s+/g, ''))) {
    return fail('bad_input', 'Caută după numele firmei sau după CUI (cel mult 10 cifre). Un cod numeric personal nu este un termen de căutare.')
  }
  const cui = parseCui(q)
  const rows = (await companyApi(`search?q=${encodeURIComponent(cui ? String(cui) : q)}&limit=${limit}`)) || []
  const data = rows.map(r => maskCui({ name: r.name, cui: r.cui, county: r.county, status: r.statusLabel }))
  const text = data.length
    ? data.map(r => `${r.name} · ${cuiText(r)} · ${r.county || 'n/a'} · ${r.status || 'n/a'}`).join('\n')
    : `Nicio firmă găsită pentru „${q}”.`
  return { ok: true, data, text }
}

async function getCompany(db, user, args) {
  const cui = parseCui(args.cui)
  if (!cui) return fail('bad_input', 'CUI invalid: 2 până la 10 cifre, cu sau fără RO.')
  const pre = await usageToday(db, user)
  if (!pre.cuis.includes(cui) && pre.used >= pre.limit) return fail('limit', limitText(pre.limit))
  const raw = await companyApi(`company/${cui}`)
  if (!raw) return fail('not_found', `Nu există o firmă cu CUI ${cui} în registrul comerțului.`)
  if (!(await chargeLookup(db, user, cui))) return fail('limit', limitText(pre.limit))
  const shown = withoutHiddenNames(raw.administrators ? { ...raw, administrators: namesakeBirthPlaces(raw.administrators) } : raw)
  const company = (await namesLocked(user)) ? nameLock.lockAnswer({ data: shown }).data : shown
  return { ok: true, data: company, text: companyText(company) }
}

async function getFinancials(db, user, args) {
  const cui = parseCui(args.cui)
  if (!cui) return fail('bad_input', 'CUI invalid: 2 până la 10 cifre, cu sau fără RO.')
  const want = intArg(args.years, 1, 6) ?? 3
  if (want === null) return fail('bad_input', 'years trebuie să fie între 1 și 6.')
  const pre = await usageToday(db, user)
  if (!pre.cuis.includes(cui) && pre.used >= pre.limit) return fail('limit', limitText(pre.limit))
  const raw = await companyApi(`company/${cui}/financials`)
  if (raw === null) return fail('not_found', `Nu există o firmă cu CUI ${cui} în registrul comerțului.`)
  if (!(await chargeLookup(db, user, cui))) return fail('limit', limitText(pre.limit))
  const years = (raw || []).slice().sort((a, b) => b.year - a.year).slice(0, want).map(summarizeYear)
  const name = raw?.[0]?.company || null
  return { ok: true, data: { cui, name, years }, text: financialsText(name, cui, years) }
}

function courtCaseText(c) {
  const when = c.nextHearing ? `termen următor ${roDay(c.nextHearing)}`
    : c.lastRuling ? `ultima soluție ${roDay(c.lastRuling.date)}: ${c.lastRuling.solution}` : null
  return [`dosarul ${c.number}`, c.court, c.object, `rol ${c.role}`, when].filter(Boolean).join(', ')
}

async function getCourtCases(db, user, args) {
  const cui = parseCui(args.cui)
  if (!cui) return fail('bad_input', 'CUI invalid: 2 până la 10 cifre, cu sau fără RO.')
  const want = intArg(args.limit, 1, 10) ?? 5
  if (want === null) return fail('bad_input', 'limit trebuie să fie între 1 și 10.')
  const pre = await usageToday(db, user)
  if (!pre.cuis.includes(cui) && pre.used >= pre.limit) return fail('limit', limitText(pre.limit))
  const d = await companyApi(`company/${cui}/courts?limit=${want}`)
  if (d === null) return fail('not_found', `Nu există o firmă cu CUI ${cui} în registrul comerțului.`)
  if (d.status === 'error') return fail('upstream', 'Portalul instanțelor (portal.just.ro) nu răspunde acum. Încearcă din nou în câteva minute.')
  if (!(await chargeLookup(db, user, cui))) return fail('limit', limitText(pre.limit))
  if (d.status === 'pending') {
    return { ok: true, data: d, text: `Caut încă dosarele firmei ${d.name} pe portal.just.ro: are multe dosare. Întreabă din nou peste un minut.` }
  }
  if (d.total === 0) {
    return { ok: true, data: d, text: `${d.name}: niciun dosar pe portal.just.ro în care firma să fie parte (verificat ${roDay(d.checkedAt)}).` }
  }
  const sides = [d.asPlaintiff && `reclamantă sau creditoare în ${d.asPlaintiff}`,
    d.asDefendant && `pârâtă, debitoare sau intimată în ${d.asDefendant}`].filter(Boolean).join('; ')
  const lines = [
    `${d.name}: ${d.total} ${d.total === 1 ? 'dosar' : 'dosare'} pe portal.just.ro în care firma e parte` +
    `${d.upcoming ? `, ${d.upcoming} cu termen viitor` : ''}.` +
    (sides ? ` ${sides[0].toUpperCase()}${sides.slice(1)}.` : ''),
    ...d.cases.map((c, i) => `${i + 1}. ${courtCaseText(c)}`),
    d.status === 'truncated' ? 'Firma are peste 1.000 de dosare într-un interval, deci lista poate fi incompletă.' : null,
    `Sursa: portal.just.ro, verificat ${roDay(d.checkedAt)}. Fișa completă: ${companyUrl(cui)}`,
  ]
  return { ok: true, data: d, text: lines.filter(Boolean).join('\n') }
}

const RISK_LEVEL = { high: 'Risc ridicat', medium: 'Risc moderat', low: 'Risc scăzut', partial: 'Verificare incompletă', clean: 'Fără semnale' }

async function getRiskAnalysis(db, user, args) {
  const cui = parseCui(args.cui)
  if (!cui) return fail('bad_input', 'CUI invalid: 2 până la 10 cifre, cu sau fără RO.')
  const pre = await usageToday(db, user)
  if (!pre.cuis.includes(cui) && pre.used >= pre.limit) return fail('limit', limitText(pre.limit))
  const r = await companyApi(`company/${cui}/risk`)
  if (r === null) return fail('not_found', `Nu există o firmă cu CUI ${cui} în registrul comerțului.`)
  if (!(await chargeLookup(db, user, cui))) return fail('limit', limitText(pre.limit))
  const row = c => `- ${c.label}: ${c.value}`
  const rows = state => r.checks.filter(c => c.state === state && !r.summary?.includes(`${c.label}: ${c.value}`)).map(row)
  const lines = [
    `CUI ${cui}: ${RISK_LEVEL[r.riskLevel] || RISK_LEVEL.partial}${r.year ? `, bilanțul pe ${r.year}` : ''}. ${r.summary}`,
    r.peerNote,
    ...rows('flag'),
    ...rows('info'),
    ...rows('unknown'),
    r.pending ? 'Portalul instanțelor încă răspunde: întreabă din nou peste un minut pentru dosare.' : null,
    'Nu este o evaluare profesională, juridică sau financiară și privește firma, nu persoanele din ea.',
    `Cum calculăm: ${SITE}/date-publice. Fișa completă: ${companyUrl(cui)}`,
  ]
  return { ok: true, data: r, text: lines.filter(Boolean).join('\n') }
}

const leiText = v => `${Math.round(v || 0).toLocaleString('ro-RO')} lei`
const quarterText = q => (q ? `T${q.slice(5)} ${q.slice(0, 4)}` : 'n/a')

async function getPublicContracts(db, user, args) {
  const cui = parseCui(args.cui)
  if (!cui) return fail('bad_input', 'CUI invalid: 2 până la 10 cifre, cu sau fără RO.')
  const want = intArg(args.limit, 1, 10) ?? 5
  if (want === null) return fail('bad_input', 'limit trebuie să fie între 1 și 10.')
  const pre = await usageToday(db, user)
  if (!pre.cuis.includes(cui) && pre.used >= pre.limit) return fail('limit', limitText(pre.limit))
  const d = await companyApi(`company/${cui}/contracts?limit=${want}`)
  if (!d) return fail('not_found', `Nu există o firmă cu CUI ${cui} în registrul comerțului.`)
  if (!(await chargeLookup(db, user, cui))) return fail('limit', limitText(pre.limit))
  const span = `contractele publicate în SEAP între ${quarterText(d.coverage?.from)} și ${quarterText(d.coverage?.to)}`
  if (!d.contracts) {
    return { ok: true, data: d, text: `CUI ${cui} nu apare ca ofertant câștigător în ${span}.` }
  }
  const lines = [
    `CUI ${cui}: ${d.contracts} ${d.contracts === 1 ? 'contract public câștigat' : 'contracte publice câștigate'} de la ${d.authorities} ${d.authorities === 1 ? 'autoritate' : 'autorități'}, în valoare totală de ${leiText(d.value)} (${span}).` +
    (d.inConsortium ? ` ${d.inConsortium === 1 ? 'Unul a fost câștigat' : `${d.inConsortium} au fost câștigate`} în asociere, iar acolo suma e a întregului contract; singură a câștigat ${leiText(d.valueAlone)}.` : ''),
    d.topAuthorities?.length ? `Cei mai mari clienți publici: ${d.topAuthorities.slice(0, 3).map(a => `${a.name} (${leiText(a.value)})`).join('; ')}.` : null,
    ...d.latest.map((c, i) => `${i + 1}. ${roDay(c.date)}, ${c.authority}: ${c.object || 'obiect nespecificat'}, ${leiText(c.value)}${c.partners ? `, în asociere cu ${c.partners} ${c.partners === 1 ? 'firmă' : 'firme'}` : ''}`),
    `Sursa: SEAP (e-licitatie.ro), prin data.gov.ro. Fișa completă: ${companyUrl(cui)}`,
  ]
  return { ok: true, data: d, text: lines.filter(Boolean).join('\n') }
}

async function checkVat(user, args) {
  const cui = parseCui(args.cui)
  if (!cui) return fail('bad_input', 'CUI invalid: 2 până la 10 cifre, cu sau fără RO.')
  // Two registers, asked together: ANAF's domestic one (VAT payer, fiscal
  // inactivity, e-Factura) and VIES for intra-community VAT. The live VIES
  // check is a Pro line on the pricing page, so a free account gets ANAF
  // alone. Either register alone still answers; all asked down is an
  // upstream failure.
  const askAnaf = !switchedOff(await featureFlags(), 'anaf-status')
  const askVies = !!user.entitled
  if (!askAnaf && !askVies) {
    return fail('pro_required', `Verificarea live în VIES face parte din planul Pro. Planurile sunt descrise pe ${PLANS_URL}`)
  }
  const [vies, anaf] = await Promise.allSettled([askVies ? viesCheck(cui) : null, askAnaf ? companyApi(`company/${cui}/fiscal`) : null])
  const asked = [askVies && vies, askAnaf && anaf].filter(Boolean)
  if (asked.every(r => r.status === 'rejected')) throw asked[0].reason
  const v = askVies && vies.status === 'fulfilled' ? vies.value : null
  const f = anaf.status === 'fulfilled' ? anaf.value : null
  const lines = [
    !askAnaf ? null : f ? fiscalText(f) : 'ANAF: starea fiscală nu a putut fi verificată acum.',
    !askVies ? `Verificarea live în VIES (TVA intracomunitar) face parte din planul Pro: ${PLANS_URL}`
      : !v ? 'VIES nu răspunde acum.'
      : v.isValid ? `CUI ${cui} este înregistrat în scopuri de TVA intracomunitar (VIES)${v.name ? `: ${v.name}` : ''}. Verificat ${v.checkedAt}.`
        : `CUI ${cui} NU apare ca înregistrat în scopuri de TVA intracomunitar în VIES. Verificat ${v.checkedAt}.`,
  ]
  return { ok: true, data: { ...(v || {}), cui: v?.cui ?? cui, anaf: f }, text: lines.filter(Boolean).join('\n') }
}

function ngoText(n, d) {
  const y = d?.years?.[0]
  const money = y
    ? `${y.year}: venituri ${lei(y.income)}, cheltuieli ${lei(y.expenses)}, ${y.deficit ? `deficit ${lei(y.deficit)}` : `excedent ${lei(y.surplus)}`}, angajați ${y.staff ?? 'n/a'}`
    : n.income != null ? `venituri ${n.year}: ${lei(n.income)}` : 'nu are situații financiare depuse în datele noastre'
  return [
    `${n.name} · ${n.cui ? `CUI ${n.cui}` : 'fără CUI în datele ANAF'} · ${n.kind || 'ONG'} · ${[n.county, n.locality].filter(Boolean).join(', ') || 'n/a'}`,
    n.state ? `  Stare în registru: ${n.state}` : null,
    n.inactive ? '  ANAF: inactiv fiscal' : null,
    n.publicUtility ? `  Utilitate publică: ${n.publicUtility}` : null,
    `  ${money}`,
    n.purpose ? `  Scop: ${n.purpose.length > 200 ? `${n.purpose.slice(0, 200)}…` : n.purpose}` : null,
  ].filter(Boolean).join('\n')
}

async function searchNgos(args) {
  const q = String(args.query ?? '').trim()
  const where = String(args.county ?? '').trim()
  if (!q && !where) return fail('bad_input', 'Spune numele ONG-ului, CUI-ul sau județul.')
  const limit = intArg(args.limit, 1, 10) ?? 5
  if (limit === null) return fail('bad_input', 'limit trebuie să fie între 1 și 10.')
  if (/^\d{11,}$/.test(q.replace(/^ro/i, '').replace(/\s+/g, ''))) {
    return fail('bad_input', 'Caută după numele ONG-ului sau după CUI (cel mult 10 cifre).')
  }
  let county = ''
  if (where) {
    const all = (await companyApi('ngos/counties')) || []
    county = all.find(c => plain(c.county) === plain(where).replace(/^(municipiul|judetul) /, ''))?.county
    if (!county) return fail('bad_input', `Nu recunosc județul „${where}”.`)
  }
  const cui = q ? parseCui(q) : null
  const qs = new URLSearchParams({ limit: String(limit), sort: 'income' })
  if (q) qs.set('q', cui ? String(cui) : q)
  if (county) qs.set('county', county)
  const page = await companyApi(`ngos?${qs}`)
  const items = page?.items || []
  const scope = county || 'toată țara'
  if (!items.length) {
    return { ok: true, data: { total: 0, items: [] }, text: `Niciun ONG ${q ? `pentru „${q}” ` : ''}în ${scope}. Am căutat în registrul național al ONG-urilor și printre ONG-urile care au depus situații financiare.` }
  }
  const details = await Promise.all(items.map((n, i) => (n.cui && i < 3 ? companyApi(`ngos/${n.cui}`).catch(() => null) : null)))
  const list = new URLSearchParams()
  if (q) list.set('q', q)
  if (county) list.set('judet', county)
  const lines = [
    `${page.total} ${page.total === 1 ? 'ONG găsit' : 'ONG-uri găsite'} ${q ? `pentru „${q}” ` : ''}în ${scope}${page.total > items.length ? `, primele ${items.length} după venituri` : ''}:`,
    ...items.map((n, i) => ngoText(n, details[i])),
    `Sursa: registrul național al ONG-urilor (Ministerul Justiției) și situațiile financiare ONG (Ministerul Finanțelor), prin paianjenul.ro. Lista: ${SITE}/ong${list.size ? `?${list}` : ''}`,
  ]
  return { ok: true, data: { total: page.total, items: items.map((n, i) => ({ ...n, years: details[i]?.years })) }, text: lines.join('\n') }
}

async function advancedSearch(db, user, args) {
  if (!user.entitled) {
    return fail('pro_required', `Explorarea avansată (filtre după județ, CAEN, cifră de afaceri, angajați) face parte din planul Pro. Planurile sunt descrise pe ${PLANS_URL}`)
  }
  const p = new URLSearchParams()
  if (args.county !== undefined && args.county !== '') {
    const county = String(args.county).trim()
    if (county.length > 40) return fail('bad_input', 'Județ invalid.')
    p.set('county', county)
  }
  if (args.caen !== undefined && args.caen !== '') {
    if (!/^\d{1,4}$/.test(String(args.caen))) return fail('bad_input', 'CAEN: 1 până la 4 cifre.')
    p.set('caen', String(args.caen))
  }
  for (const key of ['minTurnover', 'maxTurnover', 'minEmployees', 'maxEmployees']) {
    const v = intArg(args[key], 0, Number.MAX_SAFE_INTEGER)
    if (v === null) return fail('bad_input', `${key} trebuie să fie un număr întreg pozitiv.`)
    if (v !== undefined) p.set(key, String(v))
  }
  const year = intArg(args.year, 2019, 2030)
  if (year === null) return fail('bad_input', 'An invalid.')
  if (year !== undefined) p.set('year', String(year))
  const sort = args.sort ?? 'turnover'
  if (!ADV_SORTS.includes(sort)) return fail('bad_input', `sort: unul dintre ${ADV_SORTS.join(', ')}.`)
  p.set('sort', sort)
  const limit = intArg(args.limit, 1, 50) ?? 20
  const offset = intArg(args.offset, 0, 5000) ?? 0
  if (limit === null || offset === null) return fail('bad_input', 'limit 1-50, offset 0-5000.')
  const left = await limits.rowsLeft(db, user)
  if (left <= 0) return fail('limit', limits.monthlyRowsText())
  p.set('limit', String(Math.min(limit, left)))
  if (offset) p.set('offset', String(offset))
  const raw = await companyApi(`search/advanced?${p}`)
  const rows = (raw?.rows || []).map(r => maskCui(r))
  await limits.chargeRows(db, user, rows.length)
  const head = `${rows.length}${raw?.hasMore ? '+' : ''} firme, bilanț ${raw?.year ?? 'n/a'}, sortate după ${sort}:`
  const text = rows.length
    ? [head, ...rows.map((r, i) => `${offset + i + 1}. ${r.name} · ${cuiText(r)} · ${r.county} · CAEN ${r.caen || 'n/a'} · CA ${lei(r.turnover)} · rezultat ${lei(r.netResult)} · ${r.employees ?? 'n/a'} angajați`)].join('\n')
    : 'Nicio firmă pe aceste filtre.'
  return { ok: true, data: raw ? { ...raw, rows } : raw, text }
}

// Name lookups are counted without keeping the name: the usage document
// holds a short keyed hash, so the quota store is not a log of who was
// searched and a guessed name cannot be hashed and matched against it.
// Production without NAME_KEY_SECRET gets null: the caller refuses the
// lookup rather than store a plain hash.
function nameKey(prefix, name) {
  const secret = process.env.NAME_KEY_SECRET || (process.env.NODE_ENV === 'production' ? '' : 'dev-only-name-key')
  if (!secret) return null
  const n = String(name).normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
  return `${prefix}:${crypto.createHmac('sha256', secret).update(n).digest('hex').slice(0, 16)}`
}

const NAME_KEY_MISSING = 'Căutarea după nume nu este disponibilă momentan. Încearcă din nou mai târziu.'

async function gate(db, user, key) {
  const pre = await usageToday(db, user)
  if (!pre.cuis.includes(key) && pre.used >= pre.limit) return fail('limit', limitText(pre.limit))
  return null
}

async function charge(db, user, key) {
  if (await chargeLookup(db, user, key)) return null
  return fail('limit', limitText(dailyLimit(user)))
}

const SANCTION_NOTE = 'Potrivire după nume în listele consolidate UE, ONU și SUA (OFAC); o potrivire trebuie confirmată pe lista oficială, iar lipsa ei nu e o garanție juridică.'

// The lists carry names and aliases only, so a hit can be a namesake: every
// hit is labelled as unverified, in the text and in the data.
const SANCTION_HIT = 'potrivire după nume, neverificată; confirmați pe lista oficială'
const labelHit = m => ({ ...m, match: 'name', verified: false })
const hitText = m => `${m.name} (${m.list}${m.program ? `, ${m.program}` : ''}, ref ${m.ref})`

async function screenName(name) {
  const data = await companyApi(`sanctions/search?q=${encodeURIComponent(name)}&limit=5`)
  if (!data) throw new UpstreamError('sanctions index missing')
  return data
}

async function checkSanctions(db, user, args) {
  if (args.cui !== undefined && args.cui !== '') {
    const cui = parseCui(args.cui)
    if (!cui) return fail('bad_input', 'CUI invalid: 2 până la 10 cifre, cu sau fără RO.')
    const blocked = await gate(db, user, cui)
    if (blocked) return blocked
    const company = withoutHiddenNames(await companyApi(`company/${cui}`))
    if (!company) return fail('not_found', `Nu există o firmă cu CUI ${cui} în registrul comerțului.`)
    // The full names are screened either way; a caller without Pro reads each
    // person back by the initials, and a hit on a person by the list entry's
    // initials too, since the entry would name them. List and ref stay, so
    // the hit can still be confirmed on the official list.
    const locked = await namesLocked(user)
    const names = [company.name, ...(company.administrators || []).map(a => a.name)].filter(Boolean).slice(0, 12)
    const screened = await Promise.all(names.map(async (n, i) => {
      const found = await screenName(n)
      if (!locked || i === 0) return { ...found, name: n }
      return { ...found, name: nameLock.initialsOf(n), matches: found.matches.map(m => ({ ...m, name: nameLock.initialsOf(m.name) })) }
    }))
    const over = await charge(db, user, cui)
    if (over) return over
    const hits = screened.filter(r => r.matches.length)
    const lines = [`${company.name} (CUI ${cui}): am verificat firma și ${names.length - 1} administratori.`]
    if (!hits.length) lines.push('Niciun nume nu apare pe listele de sancțiuni.')
    for (const h of hits) {
      lines.push(`${h.name}: ${SANCTION_HIT}. Pe listă: ${h.matches.map(hitText).join('; ')}`)
    }
    lines.push(SANCTION_NOTE, `Liste actualizate: ${screened[0]?.builtAt || 'n/a'}.`)
    if (locked && names.length > 1) lines.push(NAMES_PRO_LINE)
    return { ok: true, data: { cui, screened: screened.map(r => ({ name: r.name, matches: r.matches.map(labelHit) })), builtAt: screened[0]?.builtAt }, text: lines.join('\n') }
  }
  const name = String(args.name ?? '').trim()
  if (name.length < 3 || name.length > 120) return fail('bad_input', 'Dă un CUI sau un nume de verificat (3 până la 120 de caractere).')
  const key = nameKey('s', name)
  if (!key) return fail('unavailable', NAME_KEY_MISSING)
  const blocked = await gate(db, user, key)
  if (blocked) return blocked
  const data = await screenName(name)
  const over = await charge(db, user, key)
  if (over) return over
  const text = data.matches.length
    ? [`„${name}”: ${SANCTION_HIT}. Pe listă:`, ...data.matches.map(m => `${m.name} (${m.list}${m.program ? `, ${m.program}` : ''}, ref ${m.ref}, ${m.kind === 'person' ? 'persoană' : 'entitate'})`), SANCTION_NOTE].join('\n')
    : `„${name}” nu apare pe listele de sancțiuni UE, ONU și SUA. ${SANCTION_NOTE}`
  return { ok: true, data: { name, matches: data.matches.map(labelHit), builtAt: data.builtAt }, text }
}

// The person record that contains this company: search/people groups by
// name plus birth record, so a namesake running other firms is not merged.
async function personGroup(name, cui) {
  const groups = (await companyApi(`search/people?q=${encodeURIComponent(name)}&limit=30`)) || []
  return groups.find(g => g.companies?.some(c => c.companyCui === cui)) || null
}

async function getConnections(db, user, args) {
  const cui = parseCui(args.cui)
  if (!cui) return fail('bad_input', 'CUI invalid: 2 până la 10 cifre, cu sau fără RO.')
  const blocked = await gate(db, user, cui)
  if (blocked) return blocked
  const company = withoutHiddenNames(await companyApi(`company/${cui}`))
  if (!company) return fail('not_found', `Nu există o firmă cu CUI ${cui} în registrul comerțului.`)
  const skip = args.skipProxies === true
  const admins = (company.administrators || [])
    .filter(a => !a.hidden && !isPlaceholderPerson(a.name) && !(skip && isProxyRole(a.role))).slice(0, 15)
  const people = await Promise.all(admins.map(async a => {
    const g = await personGroup(a.name, cui)
    // The self-filter runs on the raw id: masking first would turn every
    // hidden id into null and stop this firm being excluded from its own list.
    const others = (g?.companies || []).filter(c => c.companyCui !== cui && !(skip && isProxyRole(c.role))).slice(0, 25)
      .map(c => maskCui({ name: c.companyName, cui: c.companyCui, role: c.role }))
    return { name: a.name, role: a.role, otherCompanies: others }
  }))
  const over = await charge(db, user, cui)
  if (over) return over
  if (await namesLocked(user)) people.forEach(p => { p.name = nameLock.initialsOf(p.name) })
  const lines = [`${company.name} (CUI ${cui}): ${admins.length} administratori sau reprezentanți în registru${skip ? ', fără reprezentanți ai persoanelor juridice și lichidatori' : ''}.`]
  for (const p of people) {
    lines.push(p.otherCompanies.length
      ? `${p.name} (${p.role}) mai apare la ${p.otherCompanies.length} firme: ${p.otherCompanies.map(c => `${c.name} (${cuiText(c)}, ${c.role})`).join('; ')}`
      : `${p.name} (${p.role}): nu apare la alte firme.`)
  }
  if (!admins.length) {
    lines.push(skip && (company.administrators || []).some(a => isProxyRole(a.role))
      ? 'Toți cei înscriși la această firmă sunt reprezentanți ai unor persoane juridice sau lichidatori, lăsați deoparte la cerere.'
      : 'Registrul nu are administratori înscriși pentru această firmă (de exemplu PFA sau II).')
  }
  if (people.length && (await namesLocked(user))) lines.push(NAMES_PRO_LINE)
  lines.push(`Graful complet: ${companyUrl(cui)}`)
  return { ok: true, data: { cui, name: company.name, people }, text: lines.join('\n') }
}

async function searchPerson(db, user, args) {
  const name = String(args.name ?? '').trim().replace(/\s+/g, ' ')
  const words = name.split(' ').filter(w => /^[\p{L}'-]{2,}$/u.test(w))
  if (words.length < 2 || words.length !== name.split(' ').length || name.length > 80) {
    return fail('bad_input', 'Scrie numele complet al persoanei: prenume și nume, fără caractere speciale.')
  }
  if (await namesLocked(user)) {
    return fail('pro_required', `Căutarea după numele unei persoane este inclusă în Pro. Planurile sunt descrise pe ${PLANS_URL}`)
  }
  const key = nameKey('p', name)
  if (!key) return fail('unavailable', NAME_KEY_MISSING)
  const blocked = await gate(db, user, key)
  if (blocked) return blocked
  const groups = ((await companyApi(`search/people?q=${encodeURIComponent(name)}&limit=10`)) || []).slice(0, 10)
  const over = await charge(db, user, key)
  if (over) return over
  const namesakes = groups.length > 1
  const people = namesakeBirthPlaces(groups).map(g => ({
    name: g.name,
    ...(g.birthPlace ? { birthPlace: g.birthPlace } : {}),
    companies: (g.companies || []).slice(0, 30).map(c => maskCui({ name: c.companyName, cui: c.companyCui, role: c.role })),
  }))
  if (!people.length) return { ok: true, data: { people }, text: `Nicio persoană cu numele „${name}” nu apare ca administrator în registrul comerțului.` }
  const lines = [namesakes ? `${people.length} persoane cu numele „${name}” în registrul comerțului (separate după datele de naștere din registru):` : `„${name}” în registrul comerțului:`]
  people.forEach((p, i) => {
    lines.push(`${namesakes ? `${i + 1}. ${p.name}${p.birthPlace ? `, născut(ă) în ${p.birthPlace}` : ''}: ` : ''}${p.companies.map(c => `${c.name} (${cuiText(c)}, ${c.role})`).join('; ')}`)
  })
  lines.push(SOURCE_LINE)
  return { ok: true, data: { people }, text: lines.join('\n') }
}

async function getSatelliteView(db, user, args) {
  if (!user.entitled) {
    return fail('pro_required', `Vederea din satelit a sediului face parte din planul Pro. Planurile sunt descrise pe ${PLANS_URL}`)
  }
  const cui = parseCui(args.cui)
  if (!cui) return fail('bad_input', 'CUI invalid: 2 până la 10 cifre, cu sau fără RO.')
  const blocked = await gate(db, user, cui)
  if (blocked) return blocked
  const company = await companyApi(`company/${cui}`)
  if (!company) return fail('not_found', `Nu există o firmă cu CUI ${cui} în registrul comerțului.`)
  // Sentinel-2 cloudless 2017 only: its CC BY 4.0 licence allows passing the
  // image on with attribution, which Esri's tile terms do not.
  const source = satellite.imagerySource(null)
  const t = satellite.hqTileTarget({ lat: company.lat, lng: company.lng, geoPrecision: company.geoPrecision, zoom: source.zoom })
  if (!t && isSoleTrader(company)) {
    return fail('not_found', `${company.name} este o întreprindere individuală (PFA, II, IF). Pentru ele arătăm doar județul sediului, deci nu există vedere din satelit.`)
  }
  if (!t) return fail('not_found', `Pentru ${company.name} registrul nu dă o localitate precisă, deci nu am o imagine utilă.`)
  const tileUrl = `${satellite.EOX_TILE_BASE}/${t.z}/${t.y}/${t.x}.jpg`
  let image
  try {
    const res = await fetch(tileUrl, { signal: AbortSignal.timeout(10_000) })
    if (!res.ok) throw new Error(`tile ${res.status}`)
    image = Buffer.from(await res.arrayBuffer()).toString('base64')
  } catch (e) {
    throw new UpstreamError(e.message)
  }
  const over = await charge(db, user, cui)
  if (over) return over
  const coords = satellite.formatCoords(company.lat, company.lng)
  const text = [
    `${company.name} (CUI ${cui}), sediul în ${company.locality || company.county}: imagine din satelit a localității, centrul ei la ${coords}.`,
    `Punctul cade la ${Math.round(t.leftPct)}% de la marginea stângă și ${Math.round(t.topPct)}% de sus în imagine. Registrul dă doar localitatea, nu clădirea.`,
    `Hartă: https://www.openstreetmap.org/?mlat=${company.lat}&mlon=${company.lng}#map=14/${company.lat}/${company.lng}`,
    `Imagine: ${source.attribution} (${source.link}).`,
  ].join('\n')
  return {
    ok: true,
    data: { cui, name: company.name, lat: company.lat, lng: company.lng, precision: company.geoPrecision, tileUrl, pin: { leftPct: t.leftPct, topPct: t.topPct }, attribution: source.attribution },
    text,
    images: [{ data: image, mimeType: 'image/jpeg' }],
  }
}

async function listCompanies(db, user, args) {
  if (!user.entitled) {
    return fail('pro_required', `Lista completă a firmelor după județ și activitate face parte din planul Pro. Planurile sunt descrise pe ${PLANS_URL}`)
  }
  const caen = String(args.caen ?? '').trim()
  if (!/^\d{2,4}$/.test(caen)) return fail('bad_input', 'CAEN: 2 până la 4 cifre, de exemplu 9602 sau 62.')
  const limit = intArg(args.limit, 1, 50) ?? 50
  const offset = intArg(args.offset, 0, 100000) ?? 0
  if (limit === null || offset === null) return fail('bad_input', 'limit 1-50, offset 0-100000.')
  const left = await limits.rowsLeft(db, user)
  if (left <= 0) return fail('limit', limits.monthlyRowsText())
  const p = new URLSearchParams({ caen, limit: String(Math.min(limit, left)), offset: String(offset), status: args.includeInactive ? 'all' : 'active' })
  if (args.county) p.set('county', String(args.county).trim().slice(0, 40))
  let raw
  try {
    raw = await companyApi(`companies/list?${p}`)
  } catch (e) {
    if (/400/.test(e.message)) return fail('bad_input', `Județ necunoscut: ${args.county}. Folosește numele județului, de exemplu Cluj, Timiș, București.`)
    throw e
  }
  const rows = (raw?.rows || []).map(r => maskCui(r))
  await limits.chargeRows(db, user, rows.length)
  const where = raw?.county ? `județul ${raw.county}` : 'toată țara'
  const head = `${raw?.total ?? 0} firme ${args.includeInactive ? '' : 'active '}din ${where} autorizate pentru CAEN ${caen}*; afișez ${offset + 1}-${offset + rows.length}:`
  const text = rows.length
    ? [head, ...rows.map((r, i) => `${offset + i + 1}. ${r.name} · ${cuiText(r)} · ${r.locality || r.county} · ${r.statusLabel}${r.mainCaen ? ` · activitate principală ${r.mainCaen}` : ''}`),
      '* „Autorizată” înseamnă că activitatea e trecută în registru; activitatea principală e cunoscută doar pentru firmele cu bilanț publicat în masă.',
      raw.hasMore ? `Pentru următoarele, offset ${offset + rows.length}.` : ''].filter(Boolean).join('\n')
    : `Nicio firmă ${args.includeInactive ? '' : 'activă '}din ${where} autorizată pentru CAEN ${caen}.`
  return { ok: true, data: raw ? { ...raw, rows } : raw, text }
}

async function getPersonPortfolio(db, user, args) {
  if (!user.entitled) {
    return fail('pro_required', `Cifrele cumulate ale firmelor unei persoane fac parte din planul Pro. Planurile sunt descrise pe ${PLANS_URL}`)
  }
  const name = String(args.name ?? '').trim().replace(/\s+/g, ' ')
  const words = name.split(' ').filter(w => /^[\p{L}'-]{2,}$/u.test(w))
  if (words.length < 2 || words.length !== name.split(' ').length || name.length > 80) {
    return fail('bad_input', 'Scrie numele complet al persoanei: prenume și nume.')
  }
  let anchor = null
  if (args.cui !== undefined && args.cui !== '') {
    anchor = parseCui(args.cui)
    if (!anchor) return fail('bad_input', 'CUI invalid: 2 până la 10 cifre, cu sau fără RO.')
  }
  const key = nameKey('p', name)
  if (!key) return fail('unavailable', NAME_KEY_MISSING)
  const blocked = await gate(db, user, key)
  if (blocked) return blocked
  const groups = (await companyApi(`person/portfolio?q=${encodeURIComponent(name)}${anchor ? `&cui=${anchor}` : ''}`)) || []
  const over = await charge(db, user, key)
  if (over) return over
  if (!groups.length) {
    return { ok: true, data: { people: [] }, text: anchor ? `Nu am găsit o persoană „${name}” cu rol la firma CUI ${anchor}.` : `Nicio persoană „${name}” nu apare ca administrator în registrul comerțului.` }
  }
  const namesakes = groups.length > 1
  const people = namesakeBirthPlaces(groups).map(g => ({
    ...g,
    companies: (g.companies || []).map(c => maskCui(c)),
  }))
  const lines = []
  if (namesakes) lines.push(`${people.length} persoane cu numele „${name}”; dă CUI-ul unei firme ca să o alegi pe cea potrivită.`)
  people.forEach((p, i) => {
    const t = p.totals
    lines.push(`${namesakes ? `${i + 1}. ` : ''}${p.name}${p.birthPlace ? ` (născut(ă) în ${p.birthPlace})` : ''}: ${t.companies} firme, ${t.withFigures} cu bilanț. Total: cifră de afaceri ${lei(t.turnover)}, rezultat net ${lei(t.netResult)}, ${nf.format(t.employees)} angajați.`)
    for (const c of p.companies) {
      const f = c.figures
      lines.push(`  - ${c.name} (${cuiText(c)}, ${c.role}, ${c.statusLabel || 'n/a'})${f ? `: ${f.year}, CA ${lei(f.turnover)}, rezultat ${lei(f.netResult)}, ${f.employees ?? 'n/a'} angajați` : ': fără bilanț disponibil'}`)
    }
  })
  lines.push('Cifrele sunt rezultatele firmelor din ultimul bilanț depus, nu veniturile persoanei. Un reprezentant legal (de exemplu avocat sau manager numit) poate apărea la multe firme fără să fie asociat.')
  return { ok: true, data: { people }, text: lines.join('\n') }
}

// The single entry point. `user` is the signed-in account row (callers never
// reach here anonymously). Upstream failures charge nothing.
async function activeTools() {
  const flags = await featureFlags()
  const namesPro = !switchedOff(flags, nameLock.FLAG)
  return TOOLS.filter(t => !t.flag || !switchedOff(flags, t.flag))
    .map(t => (namesPro && t.name === 'search_person' ? { ...t, plan: 'pro', description: `Pro plan only. ${t.description}` } : t))
}

async function run(db, user, name, args = {}) {
  await ensureIndexes(db)
  if (!args || typeof args !== 'object' || Array.isArray(args)) args = {}
  try {
    const gate = TOOLS.find(t => t.name === name)?.flag
    if (gate && switchedOff(await featureFlags(), gate)) {
      return fail('disabled', 'Funcția aceasta este oprită momentan pe paianjenul.ro.')
    }
    switch (name) {
      case 'search_companies': return await searchCompanies(args)
      case 'get_company': return await getCompany(db, user, args)
      case 'get_financials': return await getFinancials(db, user, args)
      case 'get_court_cases': return await getCourtCases(db, user, args)
      case 'get_risk_analysis': return await getRiskAnalysis(db, user, args)
      case 'get_public_contracts': return await getPublicContracts(db, user, args)
      case 'check_vat': return await checkVat(user, args)
      case 'advanced_search': return await advancedSearch(db, user, args)
      case 'search_ngos': return await searchNgos(args)
      case 'check_sanctions': return await checkSanctions(db, user, args)
      case 'get_connections': return await getConnections(db, user, args)
      case 'search_person': return await searchPerson(db, user, args)
      case 'get_satellite_view': return await getSatelliteView(db, user, args)
      case 'list_companies': return await listCompanies(db, user, args)
      case 'get_person_portfolio': return await getPersonPortfolio(db, user, args)
      default: return fail('unknown_tool', `Unealtă necunoscută: ${name}`)
    }
  } catch (e) {
    if (e instanceof UpstreamError || e.name === 'TimeoutError' || e.name === 'AbortError') {
      console.error(`lookup ${name} upstream failure:`, e.message)
      return fail('upstream', 'Sursa de date nu răspunde acum. Încearcă din nou în câteva minute.')
    }
    throw e
  }
}

module.exports = { TOOLS, activeTools, featureFlags, forgetFeatureFlags, switchedOff, run, usageToday, chargeLookup, bucharestDay, parseCui, maskCui, screenName, CUI_HIDDEN, FREE_DAILY, PRO_DAILY, PLANS_URL }
