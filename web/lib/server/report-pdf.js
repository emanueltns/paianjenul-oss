// The Pro verification report: one A4 PDF per firm, every section naming the
// register it came from and when it was read. Three steps, each testable on
// its own: gather() asks the data sources, model() turns the answers into
// text, render() lays that text out.
//
// It reads the same data-server paths as the card and the assistant tools,
// but never through lookup.run(), which would charge an assistant's daily
// allowance for a site download.
const fs = require('fs')
const path = require('path')
const PDFDocument = require('pdfkit')
const { companyApi, viesCheck } = require('./upstream')
const { featureFlags, switchedOff, maskCui, CUI_HIDDEN } = require('./lookup')
const { isPlaceholderPerson } = require('../person-roles')

// company/<cui> can hold ~8 s on a firm's first ANAF fiscal check, and the
// sanctions and connections sections need its administrators, so it waits
// longer than the rest.
const COMPANY_WAIT_MS = 9000
const SECTION_WAIT_MS = 4000
const MAX_SCREENED = 12
const MAX_FOLLOWED = 15
const CASES_SHOWN = 10
const CONTRACTS_SHOWN = 5
const LINKS_SHOWN = 10
const YEARS_SHOWN = 6
const SITE = 'paianjenul.ro'

// ── Gather ───────────────────────────────────────────────────────────────

// One section's answer, never a rejection: { ok, data, at } or
// { ok:false, error, at }. A slow source loses the race and its section
// says so; the fetch behind it is left to its own timeout.
function settle(fn, ms, now) {
  let timer
  const late = new Promise(resolve => {
    timer = setTimeout(() => resolve({ ok: false, error: 'timeout', at: now() }), ms)
  })
  const answer = Promise.resolve().then(fn).then(
    data => ({ ok: true, data, at: now() }),
    err => ({ ok: false, error: err?.message || String(err), at: now() }),
  )
  return Promise.race([answer, late]).finally(() => clearTimeout(timer))
}

// An administrator who objected arrives as { name: null, initials, role,
// hidden: true } and is listed by initials, as on the card, but never
// screened or followed. The label covers an answer without initials.
const HIDDEN_ADMIN = 'Administrator ascuns la cerere'
const hiddenName = a => a.initials || HIDDEN_ADMIN
const people = company => (company.administrators || []).filter(a => !a.hidden && !isPlaceholderPerson(a.name))
const hiddenPeople = company => (company.administrators || []).filter(a => a.hidden)

async function screen(api, company) {
  const names = [company.name, ...people(company).map(a => a.name)].filter(Boolean).slice(0, MAX_SCREENED)
  const answers = await Promise.all(names.map(async name => {
    const hit = await api(`sanctions/search?q=${encodeURIComponent(name)}&limit=5`)
    if (!hit) throw new Error('sanctions index missing')
    return { name, ...hit }
  }))
  return {
    screened: answers.map(a => ({ name: a.name, matches: a.matches || [] })),
    builtAt: answers[0]?.builtAt || null,
    lists: answers[0]?.lists || null,
  }
}

// The person record that holds this firm: search/people groups by name plus
// birth record, so a namesake running other firms is not merged in.
async function connect(api, cui, company) {
  const followed = await Promise.all(people(company).slice(0, MAX_FOLLOWED).map(async a => {
    const groups = (await api(`search/people?q=${encodeURIComponent(a.name)}&limit=30`)) || []
    const own = g => g.companies?.some(c => c.companyCui === cui)
    const g = groups.find(x => a.personKey && x.personKey === a.personKey && own(x)) || groups.find(own)
    const others = (g?.companies || []).filter(c => c.companyCui !== cui)
      .map(c => maskCui({ name: c.companyName, cui: c.companyCui, role: c.role }))
    return { name: a.name, role: a.role, others }
  }))
  return [...followed, ...hiddenPeople(company).map(a => ({ name: hiddenName(a), role: a.role, hidden: true, others: [] }))]
}

async function gather(cui, deps = {}) {
  const {
    api = companyApi, vies = viesCheck, flags = featureFlags, now = () => new Date(),
    companyWaitMs = COMPANY_WAIT_MS, sectionWaitMs = SECTION_WAIT_MS,
  } = deps
  const ask = (fn, ms = sectionWaitMs) => settle(fn, ms, now)
  const switches = await flags().catch(() => null)
  const on = name => !switchedOff(switches, name)

  const company = ask(() => api(`company/${cui}`), companyWaitMs)
  const financials = ask(() => api(`company/${cui}/financials`))
  const viesAnswer = ask(() => vies(cui))
  const courts = on('court-cases') ? ask(() => api(`company/${cui}/courts?limit=${CASES_SHOWN}`)) : null
  const contracts = on('public-contracts') ? ask(() => api(`company/${cui}/contracts?limit=${CONTRACTS_SHOWN}`)) : null
  const history = on('company-history') ? ask(() => api(`company/${cui}/history`)) : null

  const c = await company
  const firm = c.ok ? c.data : null
  const missing = { ok: false, error: 'company unavailable', at: c.at }
  const [sanctions, connections] = firm
    ? await Promise.all([ask(() => screen(api, firm)), ask(() => connect(api, cui, firm))])
    : [missing, missing]

  return {
    cui,
    generatedAt: now(),
    anafStatus: on('anaf-status'),
    company: c,
    financials: await financials,
    vies: await viesAnswer,
    sanctions,
    connections,
    courts: courts && await courts,
    contracts: contracts && await contracts,
    history: history && await history,
  }
}

// ── Model ────────────────────────────────────────────────────────────────

const stamp = new Intl.DateTimeFormat('ro-RO', {
  timeZone: 'Europe/Bucharest', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit',
})
const when = d => {
  const t = d instanceof Date ? d : new Date(d)
  return Number.isNaN(t.getTime()) ? String(d ?? '-') : stamp.format(t)
}
const nf = new Intl.NumberFormat('ro-RO')
const num = v => (v === null || v === undefined ? '-' : nf.format(Math.round(v)))
const lei = v => (v === null || v === undefined ? '-' : `${num(v)} lei`)
const roDay = d => (d ? String(d).slice(0, 10).split('-').reverse().join('.') : '-')
const regDay = d => (d ? String(d).replace(/\//g, '.') : '-')
const quarter = q => (q ? `T${q.slice(5)} ${q.slice(0, 4)}` : '-')
const idText = row => (row.cuiHidden ? CUI_HIDDEN : `CUI ${row.cui}`)

// Read by indicator NAME, not code: the statement forms differ (on the IFN
// form I13 is provisions and I20 the profit). Same reading as lookup.js.
const plain = t => String(t || '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().trim()
const byName = (year, pattern) => {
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

const SOURCES = {
  onrc: 'Registrul comerțului (ONRC), prin paianjenul.ro',
  anafFin: 'ANAF, situațiile financiare anuale depuse (bilanț)',
  anafVat: 'ANAF, registrul plătitorilor de TVA și al contribuabililor inactivi',
  vies: 'VIES, Comisia Europeană (ec.europa.eu), interogat live',
  courts: 'portal.just.ro, portalul instanțelor de judecată',
  seap: 'SEAP (e-licitatie.ro), prin data.gov.ro',
  history: 'Arhiva lunară paianjenul.ro a registrului comerțului (ONRC)',
  sanctions: 'Listele consolidate de sancțiuni UE, ONU și SUA (OFAC)',
}

const SANCTION_NOTE = 'Potrivirea se face după nume; o potrivire trebuie confirmată pe lista oficială, iar lipsa ei nu e o garanție juridică.'

const WHY_MISSING = {
  timeout: 'sursa nu a răspuns la timp',
  'company unavailable': 'fișa firmei din registru nu a putut fi citită',
}

function section(title, source, answer, build) {
  return {
    title,
    source,
    at: answer.at,
    ok: !!answer.ok,
    sourceLine: `Sursa: ${source}. Preluat la ${when(answer.at)}.`,
    blocks: answer.ok
      ? build(answer.data).filter(Boolean)
      : [{ text: `Indisponibil la generare (${when(answer.at)}): ${WHY_MISSING[answer.error] || 'sursa nu a putut fi citită'}.`, tone: 'warn' }],
  }
}

function identity(f, years) {
  const caenName = years.find(y => String(y.caen || '') === String(f.caenCode || '') && y.caenName)?.caenName
  return [{
    kv: [
      ['Denumire', f.name],
      ['CUI', String(f.cui)],
      ['Nr. registrul comerțului', f.reg || '-'],
      ['Formă juridică', f.legalForm || '-'],
      ['Data înregistrării', regDay(f.registrationDate)],
      ['Stare (ONRC)', f.onrcStatusLabel || '-'],
      ['Sediu social', f.address || f.locality || '-'],
      ['Activitate (CAEN)', f.caenCode ? `${f.caenCode}${caenName ? `, ${caenName}` : ''}` : '-'],
      f.euBranches?.length ? ['Sucursale în UE', f.euBranches.map(b => b.country).filter(Boolean).join(', ')] : null,
    ].filter(Boolean),
  }]
}

function administrators(f) {
  const list = (f.administrators || []).filter(a => a.hidden || !isPlaceholderPerson(a.name))
  if (!list.length) return [{ text: 'Registrul nu are administratori înscriși pentru această firmă (de exemplu PFA sau II).' }]
  return [{ list: list.map(a => `${a.hidden ? hiddenName(a) : a.name}, ${a.role}`) }]
}

function financials(raw) {
  const years = (raw || []).slice().sort((a, b) => b.year - a.year).slice(0, YEARS_SHOWN).map(summarizeYear)
  if (!years.length) return [{ text: 'Nu există bilanțuri publicate pentru această firmă.' }]
  return [{
    table: {
      cols: [0.7, 1.6, 1.5, 0.9, 1.5, 1.5],
      head: ['An', 'Cifră de afaceri (lei)', 'Rezultat net (lei)', 'Angajați', 'Datorii (lei)', 'Capitaluri (lei)'],
      rows: years.map(y => [String(y.year), num(y.turnover), num(y.netResult), num(y.employees), num(y.debts), num(y.equity)]),
    },
  }]
}

function fiscal(f) {
  if (!f) return [{ text: 'ANAF nu a dat încă o stare fiscală pentru acest cod.' }]
  if (!f.found) return [{ text: `Codul fiscal nu apare în registrul ANAF al plătitorilor (verificat de ANAF la ${roDay(f.checkedAt)}).` }]
  return [{
    kv: [
      ['Inactivitate fiscală', f.inactive ? `INACTIVĂ FISCAL din ${roDay(f.inactiveSince)}` : 'nu e declarată inactivă'],
      ['Plătitor de TVA', f.vatRegistered ? `da, din ${roDay(f.vatSince)}` : f.vatUntil ? `nu, anulat la ${roDay(f.vatUntil)}` : 'nu'],
      ['TVA la încasare', f.vatOnCollection ? `da, din ${roDay(f.vatOnCollectionSince)}` : 'nu'],
      ['TVA defalcat', f.splitVat ? 'da' : 'nu'],
      ['RO e-Factura', f.eFactura ? `înscrisă din ${roDay(f.eFacturaSince)}` : 'neînscrisă'],
      ['Verificat de ANAF la', roDay(f.checkedAt)],
    ],
  }]
}

function vat(v) {
  const rows = v.isValid
    ? [['Rezultat', 'înregistrată în scopuri de TVA intracomunitar'], v.name && ['Denumire în VIES', v.name], v.address && ['Adresă în VIES', v.address]]
    : [['Rezultat', 'nu apare ca înregistrată în scopuri de TVA intracomunitar']]
  return [{ kv: [...rows.filter(Boolean), ['Data interogării', when(v.checkedAt)]] }]
}

function sanctionsBlocks(s) {
  const hits = s.screened.filter(r => r.matches.length)
  const admins = s.screened.length - 1
  const who = admins ? `firma și ${admins} ${admins === 1 ? 'administrator' : 'administratori'}` : 'firma'
  return [
    { text: `Am verificat ${who}: ${s.screened.map(r => r.name).join('; ')}`.replace(/\.?$/, '.') },
    hits.length
      ? { list: hits.map(h => `POSIBILĂ POTRIVIRE pentru ${h.name}: ${h.matches.map(m => `${m.name} (${m.list}${m.program ? `, ${m.program}` : ''}, ref ${m.ref})`).join('; ')}`), tone: 'warn' }
      : { text: 'Niciun nume nu apare pe listele de sancțiuni.' },
    { text: SANCTION_NOTE, tone: 'muted' },
  ]
}

// The list versions are their entry counts and the day the index was built.
const LIST_NAMES = { EU: 'UE', UN: 'ONU', OFAC: 'SUA OFAC' }
function sanctionsSource(answer) {
  const d = answer.ok ? answer.data : null
  if (!d?.lists) return SOURCES.sanctions
  const lists = Object.entries(d.lists).map(([k, n]) => `${LIST_NAMES[k] || k} (${num(n)} intrări)`)
  const named = lists.length > 1 ? `${lists.slice(0, -1).join(', ')} și ${lists.at(-1)}` : lists[0]
  return `Listele consolidate de sancțiuni ${named}${d.builtAt ? `, versiunea construită la ${when(d.builtAt)}` : ''}`
}

function courtsBlocks(d) {
  if (d.status === 'pending') return [{ text: 'Căutarea dosarelor pe portal.just.ro era încă în curs la generare: firma are multe dosare.', tone: 'warn' }]
  if (!d.total) return [{ text: `Niciun dosar pe portal.just.ro în care firma să fie parte (verificat la ${roDay(d.checkedAt)}).` }]
  const cases = d.cases || []
  const sides = [d.asPlaintiff && `reclamantă sau creditoare în ${d.asPlaintiff}`, d.asDefendant && `pârâtă, debitoare sau intimată în ${d.asDefendant}`].filter(Boolean).join('; ')
  return [
    { text: `${d.total} ${d.total === 1 ? 'dosar' : 'dosare'} în care firma e parte${d.upcoming ? `, ${d.upcoming} cu termen viitor` : ''}${sides ? `. Firma este ${sides}` : ''}. Verificat pe portal la ${roDay(d.checkedAt)}.` },
    d.status === 'truncated' ? { text: 'Firma are peste 1.000 de dosare într-un interval, deci lista poate fi incompletă.', tone: 'warn' } : null,
    {
      table: {
        cols: [1.1, 1.3, 2, 0.9, 1.5],
        head: ['Dosar', 'Instanța', 'Obiect', 'Calitate', 'Termen / ultima soluție'],
        rows: cases.map(c => [c.number, c.court || '-', c.object || '-', c.role || '-',
          c.nextHearing ? `termen ${roDay(c.nextHearing)}` : c.lastRuling ? `${roDay(c.lastRuling.date)}: ${c.lastRuling.solution}` : '-']),
      },
    },
    d.total > cases.length ? { text: `Primele ${cases.length} din ${d.total}; lista completă e pe fișa firmei de pe ${SITE}.`, tone: 'muted' } : null,
  ]
}

function contractsBlocks(d) {
  const span = `contractele publicate în SEAP între ${quarter(d.coverage?.from)} și ${quarter(d.coverage?.to)}`
  if (!d.contracts) return [{ text: `Firma nu apare ca ofertant câștigător în ${span}.` }]
  return [
    { text: `${d.contracts} ${d.contracts === 1 ? 'contract public câștigat' : 'contracte publice câștigate'} de la ${d.authorities} ${d.authorities === 1 ? 'autoritate' : 'autorități'}, în valoare totală de ${lei(d.value)} (${span}).${d.inConsortium ? ` ${d.inConsortium} în asociere, unde suma e a întregului contract; singură a câștigat ${lei(d.valueAlone)}.` : ''}` },
    d.topAuthorities?.length ? { text: `Cei mai mari clienți publici: ${d.topAuthorities.slice(0, 3).map(a => `${a.name} (${lei(a.value)})`).join('; ')}.` } : null,
    d.latest?.length ? {
      table: {
        cols: [0.9, 2.2, 2.2, 1.3],
        head: ['Data', 'Autoritatea', 'Obiect', 'Valoare (lei)'],
        rows: d.latest.map(c => [roDay(c.date), c.authority || '-', c.object || '-', num(c.value)]),
      },
    } : null,
  ]
}

function connectionsBlocks(list) {
  if (!list.length) return [{ text: 'Firma nu are administratori persoane fizice în registru, deci nu are legături prin ei.' }]
  return [{
    list: list.map(p => (p.hidden ? `${p.name} (${p.role}): legăturile nu apar în raport.` : p.others.length
      ? `${p.name} (${p.role}) mai apare la ${p.others.length} ${p.others.length === 1 ? 'firmă' : 'firme'}: ${p.others.slice(0, LINKS_SHOWN).map(c => `${c.name} (${idText(c)}, ${c.role})`).join('; ')}${p.others.length > LINKS_SHOWN ? `; încă ${p.others.length - LINKS_SHOWN}` : ''}`
      : `${p.name} (${p.role}) nu apare la alte firme.`)),
  }]
}

const FIELD_NAMES = { status: 'stare', name: 'denumire', legalForm: 'formă juridică', caen: 'cod CAEN', address: 'adresă' }

// The change kinds the history endpoint (history.py, component C6) emits.
function changeText(c) {
  if (typeof c === 'string') return c
  const name = c.hidden ? hiddenName(c) : c.name
  const who = [name, c.role].filter(Boolean).join(', ')
  if (c.field === 'administrators' && c.change === 'added') return `a intrat ${who}`
  if (c.field === 'administrators' && c.change === 'removed') return `a ieșit ${who}`
  if (c.field === 'administrators' && c.change === 'role') return `${name}: rol schimbat din ${c.from ?? '-'} în ${c.to ?? '-'}`
  if (c.field === 'registry') return c.change === 'gone' ? 'firma nu mai apare în registru' : 'firma apare în registru'
  return `${FIELD_NAMES[c.field] || c.field}: din ${c.from ?? '-'} în ${c.to ?? '-'}`
}

function historyBlocks(d) {
  const months = d?.months || []
  if (!months.length) return [{ text: 'Nu avem încă luni arhivate pentru această firmă.' }]
  return [{
    list: months.map(m => {
      const changes = m.changes || []
      if (m.baseline) return `${m.month}: prima lună arhivată, punctul de pornire`
      return `${m.month}: ${changes.length ? changes.map(changeText).join('; ') : 'nicio schimbare'}`
    }),
  }]
}

// A CUI holds at most 10 digits; 11 or more is a sole trader's CNP. Ids are
// masked by key above (maskCui); this pass is the net under free text from
// the courts portal and SEAP, which can quote one. Figures are formatted
// with thousand separators before this point, so 11+ bare digits are never
// an amount, and a registration number (J2002000372404) keeps its leading
// letter, which the look-behind leaves alone.
const BARE_ID = /(?<![\p{L}\p{N}])\d{11,}(?!\p{N})/gu
const scrub = v => (typeof v === 'string' ? v.replace(BARE_ID, CUI_HIDDEN)
  : Array.isArray(v) ? v.map(scrub)
    : v && typeof v === 'object' && !(v instanceof Date) ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, scrub(x)]))
      : v)

function model(r) {
  const firm = r.company.ok ? r.company.data : null
  const years = r.financials.ok ? r.financials.data || [] : []
  // portal.just.ro itself failing comes back as data, not as an error.
  const courts = r.courts?.ok && r.courts.data?.status === 'error' ? { ok: false, at: r.courts.at } : r.courts
  const history = r.history?.ok && r.history.data === null ? null : r.history
  const sections = [
    section('Identitate', SOURCES.onrc, r.company, f => identity(f, years)),
    section('Administratori și reprezentanți', SOURCES.onrc, r.company, administrators),
    section('Situații financiare', SOURCES.anafFin, r.financials, financials),
    r.anafStatus ? section('Stare fiscală și TVA (ANAF)', SOURCES.anafVat, r.company, f => fiscal(f.fiscal)) : null,
    section('TVA intracomunitar (VIES)', SOURCES.vies, r.vies, vat),
    section('Sancțiuni internaționale', sanctionsSource(r.sanctions), r.sanctions, sanctionsBlocks),
    courts ? section('Dosare în instanță', SOURCES.courts, courts, courtsBlocks) : null,
    r.contracts ? section('Contracte publice', SOURCES.seap, r.contracts, contractsBlocks) : null,
    section('Conexiuni prin administratori', SOURCES.onrc, r.connections, connectionsBlocks),
    history ? section('Istoric lunar', SOURCES.history, history, historyBlocks) : null,
  ].filter(Boolean)
  return scrub({
    title: 'Raport de verificare',
    firm: firm?.name || `CUI ${r.cui}`,
    cui: r.cui,
    generated: `Generat la ${when(r.generatedAt)} (ora României) pe ${SITE}`,
    sections,
    sources: sections.map(s => [s.title, s.source, when(s.at), s.ok ? 'preluat' : 'indisponibil la generare']),
    disclaimer: `Raport generat automat din registre publice, cu datele disponibile la ora generării. Verificați informațiile esențiale la sursa oficială. ${SITE}`,
  })
}

// ── Render ───────────────────────────────────────────────────────────────

// Read from the working directory: standalone server.js changes into its own
// folder, and next.config.js copies this folder there (file tracing cannot
// see a runtime read). Built-in Helvetica has no ș or ț, and pdfkit's
// standard-font loader cannot find its data from inside the bundle, so the
// document never touches a standard font.
const FONT_DIR = path.join(process.cwd(), 'lib/server/fonts')
let fontFiles = null
function fonts() {
  if (!fontFiles) {
    fontFiles = {
      regular: fs.readFileSync(path.join(FONT_DIR, 'NotoSans-Regular.ttf')),
      bold: fs.readFileSync(path.join(FONT_DIR, 'NotoSans-Bold.ttf')),
    }
  }
  return fontFiles
}

const INK = '#1f2328'
const MUTED = '#5b6470'
const WARN = '#a1400c'
const LINE = '#d0d4da'
const SHADE = '#eef0f3'
const ACCENT = '#c92a10'

const bottom = doc => doc.page.height - doc.page.margins.bottom
const contentWidth = doc => doc.page.width - doc.page.margins.left - doc.page.margins.right

function room(doc, h) {
  if (doc.y + h > bottom(doc)) doc.addPage()
}

function kv(doc, rows) {
  const x0 = doc.page.margins.left
  const labelW = 140
  const valueW = contentWidth(doc) - labelW
  doc.fontSize(9.5)
  for (const [label, value] of rows) {
    const h = Math.max(doc.font('bold').heightOfString(label, { width: labelW - 8 }), doc.font('body').heightOfString(value, { width: valueW })) + 3
    room(doc, h)
    const y = doc.y
    doc.font('bold').fillColor(MUTED).text(label, x0, y, { width: labelW - 8 })
    doc.font('body').fillColor(INK).text(value, x0 + labelW, y, { width: valueW })
    doc.x = x0
    doc.y = y + h
  }
}

function table(doc, { cols, head, rows }) {
  const x0 = doc.page.margins.left
  const total = cols.reduce((a, b) => a + b, 0)
  const widths = cols.map(c => (c / total) * contentWidth(doc))
  const pad = 3
  const draw = (cells, isHead) => {
    const face = isHead ? 'bold' : 'body'
    doc.font(face).fontSize(8.5)
    const h = Math.max(...cells.map((c, i) => doc.heightOfString(c, { width: widths[i] - 2 * pad }))) + 2 * pad
    if (doc.y + h > bottom(doc)) {
      doc.addPage()
      if (!isHead) draw(head, true)
      doc.font(face).fontSize(8.5)
    }
    const y = doc.y
    if (isHead) doc.rect(x0, y, contentWidth(doc), h).fill(SHADE)
    let x = x0
    cells.forEach((c, i) => {
      doc.fillColor(INK).text(c, x + pad, y + pad, { width: widths[i] - 2 * pad })
      x += widths[i]
    })
    doc.moveTo(x0, y + h).lineTo(x0 + contentWidth(doc), y + h).lineWidth(0.5).strokeColor(LINE).stroke()
    doc.x = x0
    doc.y = y + h
  }
  draw(head, true)
  rows.forEach(r => draw(r, false))
}

function block(doc, b) {
  const x0 = doc.page.margins.left
  const color = b.tone === 'warn' ? WARN : b.tone === 'muted' ? MUTED : INK
  if (b.kv) kv(doc, b.kv)
  else if (b.table) table(doc, b.table)
  else if (b.list) {
    doc.font('body').fontSize(9.5).fillColor(color)
    for (const item of b.list) {
      room(doc, 14)
      doc.text(`•  ${item}`, x0, doc.y, { width: contentWidth(doc) })
      doc.moveDown(0.15)
    }
  } else if (b.text) {
    doc.font('body').fontSize(b.tone === 'muted' ? 8.5 : 9.5).fillColor(color).text(b.text, x0, doc.y, { width: contentWidth(doc) })
  }
  doc.moveDown(0.35)
}

function render(m) {
  return new Promise((resolve, reject) => {
    const f = fonts()
    const doc = new PDFDocument({
      size: 'A4',
      margins: { top: 54, bottom: 60, left: 54, right: 54 },
      bufferPages: true,
      font: f.regular,
      info: { Title: `${m.title}: ${m.firm}`, Author: SITE, Creator: SITE, Subject: `CUI ${m.cui}` },
    })
    doc.registerFont('body', f.regular)
    doc.registerFont('bold', f.bold)
    const chunks = []
    doc.on('data', c => chunks.push(c))
    doc.on('end', () => resolve(Buffer.concat(chunks)))
    doc.on('error', reject)

    const x0 = doc.page.margins.left
    const w = contentWidth(doc)
    doc.font('bold').fontSize(9).fillColor(ACCENT).text(SITE.toUpperCase(), x0, doc.y, { width: w, characterSpacing: 1.2 })
    doc.font('bold').fontSize(20).fillColor(INK).text(m.title, { width: w })
    doc.font('bold').fontSize(14).text(m.firm, { width: w })
    doc.font('body').fontSize(9).fillColor(MUTED).text(`CUI ${m.cui} · ${m.generated}`, { width: w })
    doc.moveDown(0.6)
    doc.moveTo(x0, doc.y).lineTo(x0 + w, doc.y).lineWidth(1).strokeColor(ACCENT).stroke()
    doc.moveDown(0.8)

    m.sections.forEach((s, i) => {
      room(doc, 60)
      doc.font('bold').fontSize(12.5).fillColor(INK).text(`${i + 1}. ${s.title}`, x0, doc.y, { width: w })
      doc.moveDown(0.3)
      s.blocks.forEach(b => block(doc, b))
      doc.font('body').fontSize(8).fillColor(MUTED).text(s.sourceLine, x0, doc.y, { width: w })
      doc.moveDown(1)
    })

    room(doc, 80)
    doc.font('bold').fontSize(12.5).fillColor(INK).text('Surse', x0, doc.y, { width: w })
    doc.moveDown(0.3)
    table(doc, { cols: [1.6, 3, 1.2, 1.2], head: ['Secțiune', 'Sursa', 'Preluat la', 'Stare'], rows: m.sources })
    doc.moveDown(0.8)
    doc.font('body').fontSize(8).fillColor(MUTED).text(m.disclaimer, x0, doc.y, { width: w })

    // Written into the bottom margin, which would otherwise start a new page.
    const pages = doc.bufferedPageRange()
    for (let i = 0; i < pages.count; i++) {
      doc.switchToPage(pages.start + i)
      const keep = doc.page.margins.bottom
      doc.page.margins.bottom = 0
      doc.font('body').fontSize(7.5).fillColor(MUTED)
        .text(`${m.generated} · pagina ${i + 1} din ${pages.count}`, x0, doc.page.height - 38, { width: w, align: 'center', lineBreak: false })
      doc.page.margins.bottom = keep
    }
    doc.end()
  })
}

const isoDay = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Bucharest', year: 'numeric', month: '2-digit', day: '2-digit' })
const filename = (cui, at) => `raport-paianjenul-${cui}-${isoDay.format(new Date(at))}.pdf`

module.exports = { gather, model, render, filename, COMPANY_WAIT_MS, SECTION_WAIT_MS }
