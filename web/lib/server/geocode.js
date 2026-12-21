// The registered office on the map: the street address the registry holds
// for a company, geocoded through OpenStreetMap's Nominatim, for the Pro
// satellite view.
//
// The address is the sediu social as ONRC publishes it (the company
// endpoint's `address`: street, locality, county). ANAF's own adresa sediu
// social agrees with it; VIES answers with the domiciliu fiscal instead, which
// for a firm managed elsewhere is another building (14399840: registered at
// Șos. Virtuții 148, Sector 6; fiscal domicile at Gara Herăstrău 6, Sector 2).
// officeAddress is the one place that decides which address is pinned.
//
// Nominatim usage policy (operations.osmfoundation.org/policies/nominatim):
// at most one request per second for the whole application, an identifying
// User-Agent, and results cached. The gate below is process-wide and every
// answer, a miss included, is stored per CUI and address forever, so one
// address costs one request in the life of the cache.
const crypto = require('crypto')

const NOMINATIM_URL = process.env.NOMINATIM_URL || 'https://nominatim.openstreetmap.org'
const USER_AGENT = 'paianjenul.ro/1.0 (+https://www.paianjenul.ro; contact@paianjenul.ro)'
// One second is the policy's ceiling, the margin absorbs clock jitter.
const MIN_INTERVAL_MS = 1100
// A visitor waits for the satellite tile, so a long queue answers with the
// town centre now rather than holding the card.
const MAX_WAIT_MS = 8000

const fold = (s) => String(s || '')
  .normalize('NFD').replace(/\p{M}/gu, '')
  .toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()

// OSM spells Romanian with the comma-below letters; the registry often has
// the older cedilla ones.
const commaBelow = (s) => s.replace(/ş/g, 'ș').replace(/Ş/g, 'Ș').replace(/ţ/g, 'ț').replace(/Ţ/g, 'Ț')

const STREET_TYPES = [
  [/^(str|strada)$/, 'Strada'],
  [/^(sos|soseaua)$/, 'Șoseaua'],
  [/^(b dul|bd|bdul|bld|bulev|bulevardul)$/, 'Bulevardul'],
  [/^(cal|calea)$/, 'Calea'],
  [/^(al|aleea)$/, 'Aleea'],
  [/^(spl|splaiul)$/, 'Splaiul'],
  [/^(int|intr|intrarea)$/, 'Intrarea'],
  [/^(p ta|pta|piata)$/, 'Piața'],
  [/^(prel|prelungirea)$/, 'Prelungirea'],
  [/^(drm|drumul)$/, 'Drumul'],
]

// Titles the registry abbreviates inside street names and OSM spells out.
const NAME_WORDS = [
  [/^(g ral|gral|gen)$/, 'General'],
  [/^dr$/, 'Doctor'],
  [/^(mr|maior)$/, 'Maior'],
  [/^(lt|lt col)$/, 'Locotenent'],
  [/^col$/, 'Colonel'],
  [/^(cpt|cap)$/, 'Căpitan'],
  [/^(sf|sfantul)$/, 'Sfântul'],
  [/^(av|aviator)$/, 'Aviator'],
  [/^prof$/, 'Profesor'],
  [/^ing$/, 'Inginer'],
  [/^mar$/, 'Mareșal'],
  [/^sold$/, 'Soldat'],
  [/^(sg|serg)$/, 'Sergent'],
  [/^slt$/, 'Sublocotenent'],
  [/^plt$/, 'Plutonier'],
]

const HOUSE_NUMBER = /^\d+(?:[A-Za-z]|[/-][0-9A-Za-z]+)*$/

const lookUp = (table, token) => table.find(([re]) => re.test(fold(token)))?.[1]

// Which address is pinned, and in which pieces: the registry's street string
// and the locality and county it sits in. `address` is "street, locality,
// county" as the data API joins it.
function officeAddress(company) {
  const { address, locality, county } = company || {}
  if (!address || !locality || !county) return null
  const suffix = `, ${locality}, ${county}`
  if (!address.endsWith(suffix)) return null
  return { street: address.slice(0, -suffix.length), locality, county }
}

// The ONRC locality as a place name, and the Bucharest sector when there is
// one: "Bucureşti Sectorul 6", "Municipiul Brăila", "Sat Ocoale, Comuna
// Gârda de Sus", "Loc. Odobeşti, Oraş Odobeşti".
function parseLocality(locality, county) {
  const sector = /^bucuresti sectorul ([1-6])$/.exec(fold(locality))
  if (sector) return { city: 'București', sector: Number(sector[1]) }
  if (fold(county) === 'bucuresti') return null
  const strip = (s) => s.trim().replace(/^(?:(?:municipiul|orașul|oraşul|oraș|oraş|comuna|sat)\s+|loc\.\s*)/i, '')
  const [first, parent] = locality.split(',')
  return { city: strip(first), parent: parent ? strip(parent) : null }
}

// The registry address in the pieces a structured Nominatim search takes, or
// null when there is no street and house number to look for. Without both,
// the best possible answer is the town, which the registry already gives.
function parseRegistryAddress(company) {
  const office = officeAddress(company)
  if (!office) return null
  const place = parseLocality(office.locality, office.county)
  if (!place) return null
  // After a comma come building details (corp, km, etaj), never the street.
  const tokens = office.street.split(',')[0].replace(/\b(nr|nr\.)\s*(?=\d)/gi, '').split(/\s+/).filter(Boolean)
  const number = tokens.length > 1 && HOUSE_NUMBER.test(tokens[tokens.length - 1]) ? tokens.pop() : null
  if (!number) return null
  const type = lookUp(STREET_TYPES, tokens[0])
  if (type) tokens.shift()
  const words = tokens.map(t => lookUp(NAME_WORDS, t) || t)
  const name = commaBelow(words.join(' ')).toLowerCase().replace(/(^|[\s.-])(\p{L})/gu, (m, sep, ch) => sep + ch.toUpperCase())
  if (!fold(name)) return null
  return {
    houseNumber: number,
    streetName: name,
    street: `${number} ${type ? `${type} ` : ''}${name}`,
    city: commaBelow(place.city),
    parent: place.parent ? commaBelow(place.parent) : null,
    sector: place.sector || null,
    county: commaBelow(office.county),
  }
}

// The structured search. A Bucharest street name repeats across sectors, so
// the sector goes in as the city and the municipality as the state: OSM files
// the sector as the district under București.
function buildQuery(parsed) {
  const place = parsed.sector
    ? { city: `Sector ${parsed.sector}`, state: 'București' }
    : { city: parsed.city, county: parsed.county }
  return {
    street: parsed.street,
    ...place,
    country: 'Romania',
    format: 'jsonv2',
    addressdetails: '1',
    limit: '3',
    'accept-language': 'ro',
  }
}

const sameNumber = (got, want) => String(got || '').split(/[;,]/).some(n => fold(n).replace(/ /g, '') === fold(want).replace(/ /g, ''))

// Every significant word of the registry's street name is in the road OSM
// returned: "Budai Deleanu" is "Strada Ion Budai Deleanu".
function sameRoad(road, name) {
  const have = new Set(fold(road).split(' '))
  const want = fold(name).split(' ').filter(w => w.length >= 3)
  return want.length > 0 && want.every(w => have.has(w))
}

function samePlace(address, parsed) {
  if (parsed.sector) {
    const districts = [address.city_district, address.district, address.suburb, address.borough].map(fold)
    return fold(address.city) === 'bucuresti' && districts.includes(`sector ${parsed.sector}`)
  }
  const county = fold(address.county).replace(/^judetul /, '')
  if (county !== fold(parsed.county)) return false
  const names = [address.city, address.town, address.village, address.hamlet, address.municipality, address.suburb].map(fold)
  return names.includes(fold(parsed.city)) || (!!parsed.parent && names.includes(fold(parsed.parent)))
}

// The first Nominatim hit that is the registry's own building: same house
// number, same street, same sector or town. Anything less is not the office,
// so it is no answer at all rather than a pin on the wrong street.
function pickMatch(results, parsed) {
  if (!Array.isArray(results)) return null
  return results.find(r => {
    const a = r?.address || {}
    const road = a.road || a.pedestrian || a.square || a.footway
    return sameNumber(a.house_number, parsed.houseNumber) && sameRoad(road, parsed.streetName) && samePlace(a, parsed)
      && Number.isFinite(Number(r.lat)) && Number.isFinite(Number(r.lon))
  }) || null
}

function hashAddress(company) {
  const office = officeAddress(company)
  const key = office ? [office.street, office.locality, office.county].map(s => s.replace(/\s+/g, ' ').trim()).join('|') : ''
  return crypto.createHash('sha256').update(key).digest('hex').slice(0, 24)
}

// Request slots handed out at least `intervalMs` apart. A slot is reserved
// before the wait, so callers arriving together queue instead of all firing
// when the clock allows one. false: the queue is longer than `maxWaitMs`.
function createRateGate(intervalMs = MIN_INTERVAL_MS, { now = Date.now, sleep = ms => new Promise(r => setTimeout(r, ms)), maxWaitMs = MAX_WAIT_MS } = {}) {
  let next = 0
  return async function wait() {
    const t = now()
    const at = Math.max(t, next)
    if (at - t > maxWaitMs) return false
    next = at + intervalMs
    if (at > t) await sleep(at - t)
    return true
  }
}

// Next can bundle this module into more than one route chunk; the rate limit
// is per process, so the gate lives on the process, not on the module.
const SHARED = Symbol.for('paianjenul.geocode')
function shared() {
  if (!globalThis[SHARED]) globalThis[SHARED] = { gate: createRateGate(), inflight: new Map(), indexed: null }
  return globalThis[SHARED]
}

class GeocodeUnavailable extends Error {}

async function askNominatim(parsed, { fetchImpl = fetch, gate = shared().gate } = {}) {
  if (!(await gate())) throw new GeocodeUnavailable('nominatim queue full')
  const url = `${NOMINATIM_URL}/search?${new URLSearchParams(buildQuery(parsed))}`
  let res
  try {
    res = await fetchImpl(url, { headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' }, signal: AbortSignal.timeout(10_000) })
  } catch (e) {
    throw new GeocodeUnavailable(e.message)
  }
  if (!res.ok) throw new GeocodeUnavailable(`nominatim ${res.status}`)
  const body = await res.json().catch(() => null)
  if (!Array.isArray(body)) throw new GeocodeUnavailable('nominatim answered without a result list')
  return body
}

function ensureIndex(coll) {
  const s = shared()
  if (!s.indexed) s.indexed = coll.createIndex({ cui: 1, addressHash: 1 }, { unique: true }).catch(() => { s.indexed = null })
  return s.indexed
}

// Where the satellite view puts the pin for this company. A street answer
// comes from the cache or Nominatim; everything else is the registry's town
// centre with the registry's own precision, so the card's honest label stays
// right. A Nominatim outage is not cached: the next visit asks again.
function townCentre(company) {
  return { lat: company.lat ?? null, lng: company.lng ?? null, precision: company.geoPrecision || null, source: 'registry', cached: false }
}

async function locateOffice({ cui, company, db, fetchImpl = fetch, gate = shared().gate, log = console }) {
  const town = townCentre(company)
  const parsed = parseRegistryAddress(company)
  if (!parsed) return town
  const addressHash = hashAddress(company)
  const coll = db.collection('geocodes')
  const fromDoc = (doc, cached) => doc.precision === 'street'
    ? { lat: doc.lat, lng: doc.lon, precision: 'street', source: doc.source, cached }
    : { ...town, cached }

  const hit = await coll.findOne({ cui, addressHash })
  if (hit) return fromDoc(hit, true)

  const { inflight } = shared()
  const key = `${cui}:${addressHash}`
  if (!inflight.has(key)) {
    inflight.set(key, (async () => {
      log.info?.(`geocode: nominatim request for ${cui}`)
      const match = pickMatch(await askNominatim(parsed, { fetchImpl, gate }), parsed)
      const doc = {
        cui, addressHash,
        lat: match ? Number(match.lat) : null,
        lon: match ? Number(match.lon) : null,
        precision: match ? 'street' : 'locality',
        source: 'nominatim',
        at: new Date(),
      }
      await ensureIndex(coll)
      await coll.updateOne({ cui, addressHash }, { $setOnInsert: doc }, { upsert: true })
      return doc
    })().finally(() => inflight.delete(key)))
  }
  try {
    return fromDoc(await inflight.get(key), false)
  } catch (e) {
    if (!(e instanceof GeocodeUnavailable)) throw e
    log.warn?.(`geocode: ${cui} stays at the town centre for now: ${e.message}`)
    return town
  }
}

module.exports = {
  USER_AGENT,
  MIN_INTERVAL_MS,
  officeAddress,
  parseRegistryAddress,
  buildQuery,
  pickMatch,
  hashAddress,
  createRateGate,
  askNominatim,
  townCentre,
  locateOffice,
  GeocodeUnavailable,
}
