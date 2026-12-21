// The data sources behind every lookup: our company API and VIES. The site's
// API proxy and the assistant tools (lookup.js) both call through here.

const { countyOnlyAnswer, isSoleTrader } = require('./sole-trader-seat')

// demoanaf.ro sunset free REST access on 2026-08-21 (402 without a paid
// key), so the data upstream is switchable: ANAF_UPSTREAM_BASE points at
// our self-hosted ONRC/ANAF service (paianjenul-api on the VPS, reached
// through its public tunnel) and ANAF_UPSTREAM_KEY is its shared secret.
// With neither set, behavior falls back to demoanaf.ro exactly as before
// (DEMOANAF_API_KEY would then need an active Pro subscription).
const ANAF_BASE = process.env.ANAF_UPSTREAM_BASE || 'https://demoanaf.ro/api'

function anafAuthHeaders() {
  if (process.env.ANAF_UPSTREAM_KEY) {
    return { 'X-Api-Key': process.env.ANAF_UPSTREAM_KEY }
  }
  const key = process.env.DEMOANAF_API_KEY
  return key ? { 'Authorization': `Bearer ${key}` } : {}
}

class UpstreamError extends Error {}

// GET one company-API path. Returns `data` from the {success, data} envelope,
// null for a 404, and throws UpstreamError for anything else. `init` adds
// fetch options, such as the cache mode of a read that must stay fresh.
// A sole trader's seat comes back as the county alone (sole-trader-seat.js).
async function companyApi(path, init = {}) {
  let res
  try {
    res = await fetch(`${ANAF_BASE}/${path}`, {
      ...init,
      headers: { 'Accept': 'application/json', ...anafAuthHeaders() },
      signal: AbortSignal.timeout(15_000),
    })
  } catch (e) {
    throw new UpstreamError(e.message)
  }
  if (res.status === 404) return null
  if (!res.ok) throw new UpstreamError(`upstream ${res.status}`)
  const body = await res.json().catch(() => null)
  if (!body || body.success === false) throw new UpstreamError('upstream refused')
  return countyOnlyAnswer(body.data)
}

// VIES quotes the registered seat in full, street included, and names no legal
// form, so the firm's own record decides whether that address is passed on. A
// firm this site cannot read keeps no address.
async function viesAddressShown(cui, viesName) {
  if (isSoleTrader({ name: viesName })) return false
  const firm = await companyApi(`company/${cui}`).catch(() => null)
  return !!firm && !isSoleTrader(firm)
}

// VAT registration from the European Commission's VIES service.
async function viesCheck(cui) {
  let res
  try {
    res = await fetch(`https://ec.europa.eu/taxation_customs/vies/rest-api/ms/RO/vat/${cui}`, {
      headers: { 'Accept': 'application/json' },
      signal: AbortSignal.timeout(10_000),
    })
  } catch (e) {
    throw new UpstreamError(e.message)
  }
  if (!res.ok) throw new UpstreamError(`upstream ${res.status}`)
  const raw = await res.json()
  // Only VALID/INVALID are verdicts. Every other userError means the
  // member state's own service answered badly, and reporting that as
  // isValid:false would read as "not VAT registered", which is a lie.
  if (raw.userError !== 'VALID' && raw.userError !== 'INVALID') {
    throw new UpstreamError(`userError ${raw.userError}`)
  }
  // VIES fills undisclosed fields with a literal "---".
  const disclosed = (v) => {
    const s = (v || '').trim()
    return s && s !== '---' ? s : null
  }
  const name = disclosed(raw.name)
  const address = disclosed(raw.address)
  return {
    cui: Number(cui),
    isValid: raw.isValid === true,
    name,
    address: address && await viesAddressShown(cui, name) ? address : null,
    checkedAt: raw.requestDate || new Date().toISOString(),
  }
}

module.exports = { ANAF_BASE, anafAuthHeaders, companyApi, viesCheck, UpstreamError }
