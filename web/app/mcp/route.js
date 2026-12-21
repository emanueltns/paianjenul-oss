import { NextResponse } from 'next/server'
import { connectToMongo } from '@/lib/server/mongo'
import oauth from '@/lib/server/oauth'
import mcp from '@/lib/server/mcp'

export const dynamic = 'force-dynamic'

const MAX_BODY = 64 * 1024
const RATE_PER_MINUTE = 60

const reply = (status, body, extra = {}) => {
  const res = body === null ? new NextResponse(null, { status }) : NextResponse.json(body, { status })
  res.headers.set('Cache-Control', 'no-store')
  for (const [k, v] of Object.entries(extra)) res.headers.set(k, v)
  return res
}

// Browsers never call this endpoint; a page on a non-https origin that does
// is a DNS-rebinding attempt or a mistake.
function originAllowed(request) {
  const origin = request.headers.get('origin')
  if (!origin) return true
  try {
    const u = new URL(origin)
    return u.protocol === 'https:' || u.hostname === 'localhost' || u.hostname === '127.0.0.1'
  } catch { return false }
}

async function rateLimited(db, userId) {
  const minute = Math.floor(Date.now() / 60_000)
  const res = await db.collection('mcp_rate').findOneAndUpdate(
    { _id: `${userId}:${minute}` },
    { $inc: { n: 1 }, $setOnInsert: { expiresAt: new Date((minute + 2) * 60_000) } },
    { upsert: true, returnDocument: 'after' }
  )
  const doc = res && res.value !== undefined ? res.value : res
  return (doc?.n || 0) > RATE_PER_MINUTE
}

export async function POST(request) {
  if (!originAllowed(request)) return reply(403, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Origin not allowed' } })

  const unauthorized = error => reply(401,
    { jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Autentificare necesară: conectează contul Paianjenul.' } },
    { 'WWW-Authenticate': oauth.wwwAuthenticate(error) })
  if (!/^Bearer\s/i.test(request.headers.get('authorization') || '')) return unauthorized()

  const bodyText = await request.text()
  if (bodyText.length > MAX_BODY) return reply(413, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Request too large' } })

  const db = await connectToMongo()
  await oauth.ensureIndexes(db)
  const user = await oauth.authenticate(db, request)
  if (!user) return unauthorized('invalid_token')
  if (await rateLimited(db, user.id)) {
    return reply(429, { jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Prea multe cereri. Încearcă din nou peste un minut.' } }, { 'Retry-After': '60' })
  }

  const out = await mcp.handle({ header: name => request.headers.get(name), bodyText, db, user })
  return reply(out.status, out.body)
}

// 2026-07-28 removed the GET stream and sessions; older clients that try
// them get the answer the spec prescribes.
export async function GET() {
  return reply(405, null, { Allow: 'POST' })
}

export async function DELETE() {
  return reply(405, null, { Allow: 'POST' })
}

export async function OPTIONS() {
  return reply(204, null, {
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type, Accept, MCP-Protocol-Version, Mcp-Method, Mcp-Name, Last-Event-ID',
    'Access-Control-Expose-Headers': 'WWW-Authenticate',
  })
}
