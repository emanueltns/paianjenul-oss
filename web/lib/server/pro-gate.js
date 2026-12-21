// The server gate in front of every Pro feature. A Pro route asks here before
// it touches the data server, so an anonymous curl gets the same 402 the
// browser draws its lock from; the browser's gate only decides what to show.
//
// Answers are plain Responses, so a route in its own file returns one as is
// and the catch-all wraps it in cors() like any other.
const accounts = require('./accounts')
const { connectToMongo } = require('./mongo')
const { featureFlags, switchedOff } = require('./lookup')
const nameLock = require('./name-lock')

function answer(body, status) {
  return Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } })
}

// Anonymous callers never reach Mongo: no cookie, no lookup.
async function hasPro(request, getDb = connectToMongo) {
  if (accounts.hasCompKey(request)) return true
  if (!accounts.readSessionCookie(request)) return false
  return (await accounts.resolveEntitlement(await getDb(), request)).pro
}

// Full names are Pro while the names-pro switch is on (name-lock.js). A
// caller whose plan cannot be read gets the initials: the lock fails closed.
async function seesNames(request, getDb = connectToMongo) {
  if (switchedOff(await featureFlags(), nameLock.FLAG)) return true
  try {
    return await hasPro(request, getDb)
  } catch (err) {
    console.error('Name lock entitlement lookup failed:', err.message)
    return false
  }
}

// null when the caller may go on, otherwise the Response to send. The plan is
// checked before the feature switch, so a refused caller costs no upstream
// call. A switched-off feature answers 200 `disabled`, the data server's own
// shape for it, and only an explicit `false` switches one off: an unreadable
// switch must not take a paid feature away.
async function requirePro(request, { flag, message }, getDb = connectToMongo) {
  let pro
  try {
    pro = await hasPro(request, getDb)
  } catch (err) {
    console.error('Pro gate entitlement lookup failed:', err.message)
    return answer({ success: false, error: 'Contul nu poate fi verificat acum. Încearcă din nou în câteva minute.' }, 503)
  }
  if (!pro) return answer({ success: false, error: message, code: 'pro_required', pro: true }, 402)
  if (flag && switchedOff(await featureFlags(), flag)) {
    return answer({ success: false, disabled: true, error: `${flag} is switched off` }, 200)
  }
  return null
}

// The /api/anaf proxy forwards any path with the server key, so the data-API
// routes behind the plan are named here and refused there without Pro. The
// data API does not check the history switch itself, so the proxy does.
const PRO_UPSTREAM = [
  { route: /^person\/portfolio$/ },
  { route: /^companies\/list$/ },
  { route: /^company\/[^/]+\/history$/, flag: 'company-history' },
]

// The route the data API will see: segments joined onto the base and parsed
// as fetch parses them (dot segments and backslashes resolved), empty ones
// dropped as server.py drops them. An encoded slash or person/./portfolio then
// reads as what it reaches. null when the path leaves the base.
function upstreamPath(base, segments) {
  const parts = url => new URL(url).pathname.split('/').filter(Boolean)
  const baseParts = parts(base)
  const got = parts(`${base}/${segments.join('/')}`)
  return baseParts.every((p, i) => got[i] === p) ? got.slice(baseParts.length).join('/') : null
}

// The gate for a proxied path: null when it is free, otherwise the requirePro
// options. A path that leaves the base is refused like a Pro one.
function proUpstream(path) {
  if (path === null) return {}
  const hit = PRO_UPSTREAM.find(p => p.route.test(path))
  return hit ? { flag: hit.flag } : null
}

module.exports = { hasPro, seesNames, requirePro, upstreamPath, proUpstream }
