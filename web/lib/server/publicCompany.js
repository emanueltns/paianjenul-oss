// Public, indexable company pages at /firma/<cui>-<slug> (task 742). Data
// comes from paianjenul-api /api/public/*, which returns allow-listed
// fields only (administrator name and role, never birth or residence).
const { companyApi } = require('./upstream')
const { featureFlags, switchedOff } = require('./lookup')
const nameLock = require('./name-lock')
const { isSoleTrader } = require('./sole-trader-seat')
const { slugify, firmPath } = require('../firm-path')

const SITE = 'https://www.paianjenul.ro'
const NOT_INDEXED_STATUS = 'Radiată'
const ACTIVE_STATUS = 'În funcțiune'

// Indexing is opt-in: the site must not invite crawlers to 2M pages until
// it runs on the VPS (Vercel Hobby forbids commercial use and bills renders).
function indexingEnabled() {
  return process.env.PUBLIC_FIRMS_INDEX === '1'
}

function parseFirmSlug(slug) {
  const m = /^(\d{1,10})(?:-|$)/.exec(slug || '')
  return m ? Number(m[1]) : null
}

// Owner, 2026-12-16: sole traders (PFA, II, IF, PF, AF) carry the person's
// full name as the firm name, so they stay searchable on-site but are marked
// noindex and kept out of Google sitemaps.
function isIndexable(company) {
  return indexingEnabled() && company.status !== NOT_INDEXED_STATUS && !isSoleTrader(company)
}

const lei = new Intl.NumberFormat('ro-RO', { maximumFractionDigits: 0 })
function formatLei(v) {
  return v == null ? null : `${lei.format(v)} lei`
}

function isActive(company) {
  return company.status === ACTIVE_STATUS
}

// A sole trader shows the county alone, on the page and in the JSON-LD
// (sole-trader-seat.js). The check is repeated here because these functions
// also take a record that did not come through companyApi.
function visibleAddress(company) {
  if (isSoleTrader(company)) return company.county || ''
  return [company.street, company.locality, company.county].filter(Boolean).join(', ')
}

// An administrator who objected comes back from the API as
// { name: null, initials, role, hidden: true } and is shown by the initials
// alone (owner, 2026-11-02). The label stands in only for an API answer that
// predates the initials.
const HIDDEN_ADMIN = 'Administrator ascuns la cerere'

// A locked administrator (name-lock.js) shows the initials and a lock: the
// name is a Pro line. An objector shows the initials with no lock.
function adminRows(company) {
  return (company.administrators || []).map((a, i) => {
    const key = `${i}-${a.role}`
    if (a.locked && !a.hidden) return { key, hidden: false, locked: true, name: a.initials, role: a.role }
    const hidden = !!a.hidden || !a.name
    return { key, hidden, locked: false, name: hidden ? (a.initials || HIDDEN_ADMIN) : a.name, role: a.role }
  })
}

// One render of /firma serves every viewer, signed in or not, so while the
// names-pro switch is on the page carries initials for everyone and the full
// name stays on /investigate, where the proxy knows the plan. An unreadable
// switch locks, as seesNames() does.
function publicRecord(company, flags) {
  if (!company || switchedOff(flags, nameLock.FLAG)) return company
  return nameLock.lockAnswer({ data: company }).data
}

// CC BY 4.0 attribution (report items L1, L2). Every financial year served
// (2020 on) comes from a CC BY 4.0 package, so no OGL-ROU line is needed.
const SOURCES = {
  onrc: 'https://data.gov.ro/organization/onrc',
  financials: 'https://data.gov.ro/dataset/?organization=mfp&q=situatii_financiare',
  licence: 'https://creativecommons.org/licenses/by/4.0/',
}

// "Date la zi la <data>": the date of the ONRC package the page was built
// from, as dataAsOf (YYYY-MM-DD) from the API. None yet, so no line.
function dataAsOf(company) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(company.dataAsOf || '')
  return m ? `${m[3]}.${m[2]}.${m[1]}` : null
}

// The question-and-answer block: visible on the page and mirrored as
// FAQPage JSON-LD. Each answer states only facts the page shows.
function faq(company) {
  const n = company.name
  const out = []
  if (company.status === ACTIVE_STATUS) {
    out.push([`Este ${n} activă?`, `Da. ${n} figurează în registrul comerțului (ONRC) cu starea „${ACTIVE_STATUS}”.`])
  } else if (company.status === NOT_INDEXED_STATUS) {
    out.push([`Este ${n} activă?`, `Nu. ${n} figurează în registrul comerțului (ONRC) ca radiată.`])
  } else if (company.status) {
    out.push([`Este ${n} activă?`, `În registrul comerțului (ONRC), ultima mențiune pentru ${n} este „${company.status}”.`])
  }
  out.push([`Care este CUI-ul firmei ${n}?`,
    `CUI-ul firmei ${n} este ${company.cui}${company.reg ? `, iar numărul de înregistrare la registrul comerțului este ${company.reg}` : ''}.`])
  // A count, never names: rich results would put the names in front of
  // searches for the people (report item B15).
  const admins = company.administrators || []
  if (admins.length) {
    const who = admins.length === 1 ? 'o persoană' : `${admins.length} persoane`
    out.push([`Cine administrează ${n}?`,
      `Conform ONRC, la ${n} figurează ${who} în conducere, în secțiunea „Administratori și reprezentanți” de pe această pagină.`])
  }
  const latest = (company.financials || [])[0]
  if (latest && latest.turnover != null) {
    const parts = [`cifră de afaceri de ${formatLei(latest.turnover)}`]
    if (latest.netResult != null) parts.push(`${latest.netResult < 0 ? 'pierdere netă' : 'profit net'} de ${formatLei(Math.abs(latest.netResult))}`)
    if (latest.employees != null) parts.push(`${latest.employees} angajați în medie`)
    out.push([`Ce cifră de afaceri a avut ${n} în ${latest.year}?`,
      `Conform bilanțului depus la ANAF pentru ${latest.year}, ${n} a raportat ${parts.join(', ')}.`])
  }
  // No seat question for a sole trader: a rich result would put a place
  // beside a person's name.
  const where = isSoleTrader(company) ? '' : visibleAddress(company)
  if (where) {
    out.push([`Unde are sediul ${n}?`, company.street
      ? `Sediul social înregistrat la ONRC este: ${where}.`
      : `Sediul social înregistrat la ONRC este în ${where}.`])
  }
  if (company.caen?.label) {
    out.push([`Ce activitate are ${n}?`, `Activitatea principală declarată în bilanț: ${company.caen.code}, ${company.caen.label}.`])
  }
  return out
}

// "23/10/1997" (ONRC) to "1997-10-23" for schema.org.
function isoDate(d) {
  const m = /^(\d{2})\/(\d{2})\/(\d{4})/.exec(d || '')
  return m ? `${m[3]}-${m[2]}-${m[1]}` : null
}

function structuredData(company) {
  const url = SITE + firmPath(company.cui, company.name)
  const latest = (company.financials || [])[0]
  const sole = isSoleTrader(company)
  const org = {
    '@type': 'Organization', '@id': `${url}#org`, name: company.name, legalName: company.name,
    taxID: String(company.cui), url,
    address: {
      '@type': 'PostalAddress', addressCountry: 'RO',
      ...(!sole && company.street && { streetAddress: company.street }),
      ...(!sole && company.locality && { addressLocality: company.locality }),
      ...(company.county && { addressRegion: company.county }),
    },
    ...(isoDate(company.registrationDate) && { foundingDate: isoDate(company.registrationDate) }),
    ...(latest?.employees != null && {
      numberOfEmployees: { '@type': 'QuantitativeValue', value: latest.employees },
    }),
  }
  const crumbs = {
    '@type': 'BreadcrumbList',
    itemListElement: [
      { '@type': 'ListItem', position: 1, name: 'paianjenul.ro', item: SITE },
      { '@type': 'ListItem', position: 2, name: company.county || 'România', item: `${SITE}/explore` },
      { '@type': 'ListItem', position: 3, name: company.name, item: url },
    ],
  }
  const faqPage = {
    '@type': 'FAQPage',
    mainEntity: faq(company).map(([q, a]) => ({
      '@type': 'Question', name: q, acceptedAnswer: { '@type': 'Answer', text: a },
    })),
  }
  return { '@context': 'https://schema.org', '@graph': [org, crumbs, faqPage] }
}

async function getPublicCompany(cui) {
  const [company, flags] = await Promise.all([companyApi(`public/company/${cui}`), featureFlags()])
  return publicRecord(company, flags)
}

async function getPublicCuis(page) {
  return companyApi(`public/cuis?page=${page}`)
}

module.exports = {
  SITE, ACTIVE_STATUS, NOT_INDEXED_STATUS, HIDDEN_ADMIN, SOURCES,
  indexingEnabled, slugify, firmPath, parseFirmSlug, isIndexable, isActive,
  isSoleTrader, visibleAddress, adminRows, publicRecord, dataAsOf,
  formatLei, faq, isoDate, structuredData, getPublicCompany, getPublicCuis,
}
