// OAuth 2.1 authorization server for assistant access (Claude, ChatGPT,
// Claude Code) plus the API keys the CLI uses.
//
// Public clients only: PKCE S256 is mandatory and there are no client
// secrets. Clients identify themselves with a Client ID Metadata Document
// (an https URL we fetch) or through Dynamic Client Registration. Every code,
// token and key is random and stored only as a hash, like sessions in
// accounts.js, so a database dump hands nobody a working credential and
// revoking is a row delete.
const crypto = require('crypto')
const { hash } = require('./accounts')
const disposable = require('./disposable-email')

// The issuer and resource must be byte-identical everywhere a client
// compares them, so they do not follow NEXT_PUBLIC_BASE_URL (inlined at build
// time, and the repo's committed .env points at an old preview host).
// OAUTH_ORIGIN exists for local verification only.
const ORIGIN = (process.env.OAUTH_ORIGIN || 'https://www.paianjenul.ro').replace(/\/$/, '')
const RESOURCE = `${ORIGIN}/mcp`
const SCOPE = 'lookup'

const CODE_TTL_MS = 60_000
const EMAIL_CODE_TTL_MS = 10 * 60_000
const EMAIL_CODE_TRIES = 5
const ACCESS_TTL_MS = 3600_000
const REFRESH_TTL_MS = 60 * 86400_000
const CIMD_REFRESH_MS = 86400_000
const MAX_API_KEYS = 3
const LAST_USED_GRANULARITY_MS = 10 * 60_000

let indexesEnsured = false
async function ensureIndexes(db) {
  if (indexesEnsured) return
  await Promise.all([
    db.collection('oauth_clients').createIndex({ clientId: 1 }, { unique: true }),
    db.collection('oauth_codes').createIndex({ codeHash: 1 }, { unique: true }),
    db.collection('oauth_codes').createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
    db.collection('email_codes').createIndex({ requestId: 1 }, { unique: true }),
    db.collection('email_codes').createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
    db.collection('oauth_tokens').createIndex({ tokenHash: 1 }, { unique: true }),
    db.collection('oauth_tokens').createIndex({ grantId: 1 }),
    db.collection('oauth_tokens').createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
    db.collection('oauth_grants').createIndex({ grantId: 1 }, { unique: true }),
    db.collection('oauth_grants').createIndex({ userId: 1 }),
    db.collection('api_keys').createIndex({ keyHash: 1 }, { unique: true }),
    db.collection('api_keys').createIndex({ userId: 1 }),
    // The per-user minute counter /mcp keeps (app/mcp/route.js).
    db.collection('mcp_rate').createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
  ]).catch(() => {})
  indexesEnsured = true
}

const random = (prefix, bytes = 32) => prefix + crypto.randomBytes(bytes).toString('base64url')

// ── Discovery documents ──────────────────────────────────────────────────

function authorizationServerMetadata() {
  return {
    issuer: ORIGIN,
    authorization_endpoint: `${ORIGIN}/oauth/authorize`,
    token_endpoint: `${ORIGIN}/api/oauth/token`,
    registration_endpoint: `${ORIGIN}/api/oauth/register`,
    revocation_endpoint: `${ORIGIN}/api/oauth/revoke`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    revocation_endpoint_auth_methods_supported: ['none'],
    scopes_supported: [SCOPE],
    client_id_metadata_document_supported: true,
    authorization_response_iss_parameter_supported: true,
    service_documentation: `${ORIGIN}/pro`,
  }
}

function protectedResourceMetadata() {
  return {
    resource: RESOURCE,
    authorization_servers: [ORIGIN],
    scopes_supported: [SCOPE],
    bearer_methods_supported: ['header'],
    resource_name: 'Paianjenul',
    resource_documentation: `${ORIGIN}/pro`,
  }
}

function wwwAuthenticate(error) {
  const parts = [`resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`, `scope="${SCOPE}"`]
  if (error) parts.push(`error="${error}"`)
  return `Bearer ${parts.join(', ')}`
}

// ── Clients ──────────────────────────────────────────────────────────────

function isLoopback(u) {
  return u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '[::1]')
}

function acceptableRedirect(uri) {
  let u
  try { u = new URL(uri) } catch { return false }
  if (u.hash) return false
  return u.protocol === 'https:' || isLoopback(u)
}

// Exact match, except that a loopback redirect may use any port (RFC 8252
// 7.3): Claude Code picks a free port per sign-in.
function redirectMatches(client, uri) {
  if (client.redirectUris.includes(uri)) return true
  let u
  try { u = new URL(uri) } catch { return false }
  if (!isLoopback(u)) return false
  return client.redirectUris.some(r => {
    let ru
    try { ru = new URL(r) } catch { return false }
    return isLoopback(ru) && ru.hostname === u.hostname && ru.pathname === u.pathname && ru.search === u.search
  })
}

function cleanName(v) {
  return typeof v === 'string' ? v.replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 80) : ''
}

// A CIMD client_id is an https URL serving a JSON document whose client_id
// is that same URL. Fetched with a short timeout and size cap, no redirects.
async function fetchClientMetadata(clientId) {
  let u
  try { u = new URL(clientId) } catch { return null }
  if (u.protocol !== 'https:' || u.hash || /^\d+\.\d+\.\d+\.\d+$/.test(u.hostname) || u.hostname.startsWith('[')) return null
  let res
  try {
    res = await fetch(clientId, { headers: { Accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(5000) })
  } catch { return null }
  if (!res.ok) return null
  const text = await res.text().catch(() => '')
  if (text.length > 20_000) return null
  let doc
  try { doc = JSON.parse(text) } catch { return null }
  if (doc.client_id !== clientId || !Array.isArray(doc.redirect_uris) || !doc.redirect_uris.length) return null
  const redirectUris = doc.redirect_uris.filter(r => typeof r === 'string' && acceptableRedirect(r)).slice(0, 10)
  if (!redirectUris.length) return null
  if (doc.token_endpoint_auth_method && doc.token_endpoint_auth_method !== 'none') return null
  return { clientId, kind: 'cimd', name: cleanName(doc.client_name) || u.hostname, redirectUris }
}

async function resolveClient(db, clientId) {
  if (typeof clientId !== 'string' || !clientId || clientId.length > 500) return null
  const col = db.collection('oauth_clients')
  const known = await col.findOne({ clientId })
  if (!clientId.startsWith('https://')) return known
  if (known && Date.now() - known.fetchedAt < CIMD_REFRESH_MS) return known
  const fresh = await fetchClientMetadata(clientId)
  if (!fresh) return known || null
  const now = new Date()
  await col.updateOne({ clientId }, { $set: { ...fresh, fetchedAt: now.getTime() }, $setOnInsert: { createdAt: now } }, { upsert: true })
  return { ...known, ...fresh }
}

// RFC 7591 registration. Returns { status, body }.
async function registerClient(db, body) {
  const bad = description => ({ status: 400, body: { error: 'invalid_client_metadata', error_description: description } })
  if (!body || typeof body !== 'object') return bad('JSON body required')
  const uris = body.redirect_uris
  if (!Array.isArray(uris) || !uris.length || uris.length > 10) return bad('redirect_uris: 1 to 10 required')
  if (!uris.every(r => typeof r === 'string' && r.length <= 500 && acceptableRedirect(r))) {
    return { status: 400, body: { error: 'invalid_redirect_uri', error_description: 'https or loopback http only, no fragment' } }
  }
  if (body.token_endpoint_auth_method && body.token_endpoint_auth_method !== 'none') return bad('only public clients (token_endpoint_auth_method none)')
  const grants = body.grant_types || ['authorization_code', 'refresh_token']
  if (!Array.isArray(grants) || grants.some(g => !['authorization_code', 'refresh_token'].includes(g))) return bad('unsupported grant_types')
  const client = {
    clientId: random('pjc_', 18),
    kind: 'dcr',
    name: cleanName(body.client_name) || 'Aplicație fără nume',
    redirectUris: uris,
    createdAt: new Date(),
  }
  // Registration is open by design (claude.ai registers from Anthropic's
  // IPs, so a per-IP cap would hit real users). Clients that never finished
  // a sign-in within a day are swept here instead.
  await db.collection('oauth_clients').deleteMany({ kind: 'dcr', usedAt: { $exists: false }, createdAt: { $lt: new Date(Date.now() - 86400_000) } })
  await db.collection('oauth_clients').insertOne(client)
  return {
    status: 201,
    body: {
      client_id: client.clientId,
      client_id_issued_at: Math.floor(client.createdAt.getTime() / 1000),
      client_name: client.name,
      redirect_uris: client.redirectUris,
      grant_types: grants,
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      scope: SCOPE,
    },
  }
}

// ── Authorization request ────────────────────────────────────────────────

// Validates /oauth/authorize parameters. An error with `redirect: false`
// must be shown on our page: sending it to an unverified redirect_uri would
// make us an open redirector.
async function checkAuthorizeRequest(db, p) {
  const client = await resolveClient(db, p.client_id)
  if (!client) return { error: 'Aplicația care cere accesul nu este recunoscută (client_id invalid).', redirect: false }
  if (typeof p.redirect_uri !== 'string' || !redirectMatches(client, p.redirect_uri)) {
    return { error: 'Adresa de întoarcere (redirect_uri) nu aparține acestei aplicații.', redirect: false }
  }
  const fail = (error, description) => ({ error: description, oauthError: error, redirect: true, client })
  if (p.response_type !== 'code') return fail('unsupported_response_type', 'response_type must be code')
  if (typeof p.code_challenge !== 'string' || !/^[A-Za-z0-9_-]{43,128}$/.test(p.code_challenge)) return fail('invalid_request', 'code_challenge required')
  if (p.code_challenge_method !== 'S256') return fail('invalid_request', 'code_challenge_method must be S256')
  if (p.scope && !String(p.scope).split(' ').includes(SCOPE)) return fail('invalid_scope', `scope must include ${SCOPE}`)
  if (p.resource && p.resource !== RESOURCE && p.resource !== ORIGIN) return fail('invalid_target', `resource must be ${RESOURCE}`)
  let redirectHost = ''
  try { redirectHost = new URL(p.redirect_uri).host } catch {}
  return { ok: true, client, clientName: client.name, redirectHost }
}

function redirectWith(redirectUri, params) {
  const u = new URL(redirectUri)
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') u.searchParams.set(k, v)
  u.searchParams.set('iss', ORIGIN)
  return u.toString()
}

async function createAuthCode(db, { userId, client, p }) {
  const code = random('pjo_')
  await db.collection('oauth_codes').insertOne({
    codeHash: hash(code),
    clientId: client.clientId,
    clientName: client.name,
    userId,
    redirectUri: p.redirect_uri,
    challenge: p.code_challenge,
    scope: SCOPE,
    expiresAt: new Date(Date.now() + CODE_TTL_MS),
  })
  return redirectWith(p.redirect_uri, { code, state: p.state })
}

function denyRedirect(p) {
  return redirectWith(p.redirect_uri, { error: 'access_denied', state: p.state })
}

// ── Email code (sign-in inside the authorize tab) ────────────────────────

async function createEmailCode(db, email) {
  const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0')
  const requestId = random('pje_', 18)
  await db.collection('email_codes').insertOne({
    requestId, email, codeHash: hash(code), tries: 0, expiresAt: new Date(Date.now() + EMAIL_CODE_TTL_MS),
  })
  return { requestId, code, minutes: EMAIL_CODE_TTL_MS / 60_000 }
}

// Returns the email on success, or { error }.
async function consumeEmailCode(db, requestId, code) {
  if (typeof requestId !== 'string' || typeof code !== 'string') return { error: 'Cod invalid.' }
  const col = db.collection('email_codes')
  const row = await col.findOneAndUpdate(
    { requestId, expiresAt: { $gt: new Date() }, tries: { $lt: EMAIL_CODE_TRIES } },
    { $inc: { tries: 1 } },
    { returnDocument: 'after' }
  )
  const doc = row && row.value !== undefined ? row.value : row
  if (!doc) return { error: 'Codul a expirat sau a fost încercat de prea multe ori. Cere unul nou.' }
  const given = Buffer.from(hash(code.replace(/\D/g, '')))
  if (given.length !== Buffer.from(doc.codeHash).length || !crypto.timingSafeEqual(given, Buffer.from(doc.codeHash))) {
    return { error: 'Cod greșit. Verifică emailul și încearcă din nou.' }
  }
  await col.deleteOne({ requestId })
  return { email: doc.email }
}

// ── Tokens ───────────────────────────────────────────────────────────────

async function issueTokens(db, grant) {
  const access = random('pja_')
  const refresh = random('pjr_')
  const now = Date.now()
  const base = { grantId: grant.grantId, userId: grant.userId, clientId: grant.clientId, scope: SCOPE }
  await db.collection('oauth_tokens').insertMany([
    { ...base, kind: 'access', tokenHash: hash(access), expiresAt: new Date(now + ACCESS_TTL_MS) },
    { ...base, kind: 'refresh', tokenHash: hash(refresh), expiresAt: new Date(now + REFRESH_TTL_MS) },
  ])
  return {
    access_token: access,
    token_type: 'Bearer',
    expires_in: ACCESS_TTL_MS / 1000,
    refresh_token: refresh,
    scope: SCOPE,
  }
}

async function revokeGrant(db, grantId, userId) {
  const filter = userId ? { grantId, userId } : { grantId }
  const { deletedCount } = await db.collection('oauth_grants').deleteOne(filter)
  if (deletedCount) await db.collection('oauth_tokens').deleteMany({ grantId })
  return deletedCount > 0
}

function pkceOk(verifier, challenge) {
  if (typeof verifier !== 'string' || !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) return false
  const computed = Buffer.from(crypto.createHash('sha256').update(verifier).digest('base64url'))
  const expected = Buffer.from(challenge)
  return computed.length === expected.length && crypto.timingSafeEqual(computed, expected)
}

// Token endpoint. `form` is the parsed x-www-form-urlencoded body. Returns
// { status, body } per RFC 6749 section 5.
async function token(db, form) {
  const err = (error, description, status = 400) => ({ status, body: { error, error_description: description } })
  const grantType = form.grant_type

  if (grantType === 'authorization_code') {
    if (typeof form.code !== 'string') return err('invalid_request', 'code required')
    const res = await db.collection('oauth_codes').findOneAndDelete({ codeHash: hash(form.code) })
    const row = res && res.value !== undefined ? res.value : res
    if (!row || row.expiresAt < new Date()) return err('invalid_grant', 'code expired or already used')
    if (form.client_id !== row.clientId) return err('invalid_grant', 'client_id does not match the code')
    if (form.redirect_uri !== row.redirectUri) return err('invalid_grant', 'redirect_uri does not match the code')
    if (!pkceOk(form.code_verifier, row.challenge)) return err('invalid_grant', 'PKCE verification failed')
    if (form.resource && form.resource !== RESOURCE && form.resource !== ORIGIN) return err('invalid_target', `resource must be ${RESOURCE}`)
    const now = new Date()
    const grant = { grantId: random('pjg_', 18), userId: row.userId, clientId: row.clientId, clientName: row.clientName, createdAt: now, lastUsedAt: now }
    await db.collection('oauth_grants').insertOne(grant)
    await db.collection('oauth_clients').updateOne({ clientId: row.clientId }, { $set: { usedAt: now } })
    return { status: 200, body: await issueTokens(db, grant) }
  }

  if (grantType === 'refresh_token') {
    if (typeof form.refresh_token !== 'string') return err('invalid_request', 'refresh_token required')
    const tokens = db.collection('oauth_tokens')
    const tokenHash = hash(form.refresh_token)
    // Rotation: the old refresh token is marked used, never deleted early, so
    // a second use (a stolen copy) is recognised and kills the whole grant.
    const res = await tokens.findOneAndUpdate(
      { tokenHash, kind: 'refresh', expiresAt: { $gt: new Date() } },
      { $set: { kind: 'refresh_used' } }
    )
    const row = res && res.value !== undefined ? res.value : res
    if (!row) {
      const used = await tokens.findOne({ tokenHash, kind: 'refresh_used' })
      if (used) await revokeGrant(db, used.grantId)
      return err('invalid_grant', 'refresh token invalid, expired or reused')
    }
    if (form.client_id && form.client_id !== row.clientId) return err('invalid_grant', 'client_id does not match')
    const grant = await db.collection('oauth_grants').findOne({ grantId: row.grantId })
    if (!grant) return err('invalid_grant', 'access was revoked')
    return { status: 200, body: await issueTokens(db, grant) }
  }

  return err('unsupported_grant_type', 'authorization_code or refresh_token')
}

// RFC 7009: always 200, whether or not the token existed.
async function revokeToken(db, value) {
  if (typeof value !== 'string') return
  const row = await db.collection('oauth_tokens').findOne({ tokenHash: hash(value) })
  if (row) await revokeGrant(db, row.grantId)
}

// ── Bearer authentication (MCP and REST v1) ──────────────────────────────

function readBearer(request) {
  const h = request.headers.get('authorization') || ''
  const m = h.match(/^Bearer\s+([A-Za-z0-9_-]{20,200})$/i)
  return m ? m[1] : null
}

// Returns the user row for a valid access token or API key, else null.
async function authenticate(db, request) {
  const bearer = readBearer(request)
  if (!bearer) return null
  const now = new Date()
  const stale = new Date(now.getTime() - LAST_USED_GRANULARITY_MS)
  let userId
  if (bearer.startsWith('pj_')) {
    const key = await db.collection('api_keys').findOne({ keyHash: hash(bearer) })
    if (!key) return null
    userId = key.userId
    db.collection('api_keys').updateOne({ _id: key._id, lastUsedAt: { $lt: stale } }, { $set: { lastUsedAt: now } }).catch(() => {})
  } else {
    const row = await db.collection('oauth_tokens').findOne({ tokenHash: hash(bearer), kind: 'access', expiresAt: { $gt: now } })
    if (!row) return null
    userId = row.userId
    db.collection('oauth_grants').updateOne({ grantId: row.grantId, lastUsedAt: { $lt: stale } }, { $set: { lastUsedAt: now } }).catch(() => {})
  }
  const user = await db.collection('users').findOne({ id: userId })
  // API keys never expire, so the throwaway-mailbox block is asked here too.
  return (await disposable.locksOut(user)) ? null : user
}

// ── What /cont shows and revokes ─────────────────────────────────────────

async function listGrants(db, userId) {
  const rows = await db.collection('oauth_grants').find({ userId }).sort({ createdAt: -1 }).limit(50).toArray()
  return rows.map(g => ({ id: g.grantId, name: g.clientName || 'Aplicație', createdAt: g.createdAt, lastUsedAt: g.lastUsedAt }))
}

async function listApiKeys(db, userId) {
  const rows = await db.collection('api_keys').find({ userId }).sort({ createdAt: -1 }).toArray()
  return rows.map(k => ({ id: k.keyId, prefix: k.prefix, createdAt: k.createdAt, lastUsedAt: k.lastUsedAt?.getTime() ? k.lastUsedAt : null }))
}

// Returns { key } once (never stored in clear), or { error }.
async function createApiKey(db, userId) {
  const count = await db.collection('api_keys').countDocuments({ userId })
  if (count >= MAX_API_KEYS) return { error: `Poți avea cel mult ${MAX_API_KEYS} chei. Șterge una mai întâi.` }
  const key = random('pj_')
  const now = new Date()
  await db.collection('api_keys').insertOne({
    keyId: random('pjk_', 12), keyHash: hash(key), prefix: key.slice(0, 10), userId, createdAt: now, lastUsedAt: new Date(0),
  })
  return { key }
}

async function deleteApiKey(db, userId, keyId) {
  const { deletedCount } = await db.collection('api_keys').deleteOne({ userId, keyId })
  return deletedCount > 0
}

module.exports = {
  ORIGIN, RESOURCE, SCOPE, MAX_API_KEYS,
  ensureIndexes, authorizationServerMetadata, protectedResourceMetadata, wwwAuthenticate,
  resolveClient, registerClient, checkAuthorizeRequest, createAuthCode, denyRedirect,
  createEmailCode, consumeEmailCode, token, revokeToken, revokeGrant, authenticate,
  listGrants, listApiKeys, createApiKey, deleteApiKey,
}
