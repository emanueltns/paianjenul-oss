// Signed one-click links in the owner's feedback emails (task 728).
//
// The token is an HMAC over `id:action[:sha]` with FEEDBACK_ACTION_SECRET,
// which lives in Vercel (to check) and on the VPS (to sign). A merge link is
// bound to the PR head sha the owner previewed, so a later push to the same
// branch cannot ride an old click into production.
const crypto = require('crypto')

const ACTIONS = ['go', 'reject', 'merge']
const SITE = process.env.NEXT_PUBLIC_BASE_URL || 'https://www.paianjenul.ro'

function secret() {
  const s = process.env.FEEDBACK_ACTION_SECRET
  if (!s || s.length < 32) throw new Error('FEEDBACK_ACTION_SECRET missing or too short')
  return s
}

function sign(id, action, sha = '') {
  return crypto.createHmac('sha256', secret()).update(`${id}:${action}:${sha}`).digest('base64url')
}

function verify(id, action, sha, token) {
  if (!ACTIONS.includes(action) || typeof token !== 'string' || !/^[0-9a-f]{24}$/.test(id)) return false
  if (action === 'merge' && !/^[0-9a-f]{40}$/.test(sha || '')) return false
  let expected
  try { expected = Buffer.from(sign(id, action, sha || '')) } catch { return false }
  const given = Buffer.from(token)
  return given.length === expected.length && crypto.timingSafeEqual(given, expected)
}

function actionUrl(id, action, sha = '') {
  const q = new URLSearchParams({ id: String(id), a: action, t: sign(String(id), action, sha) })
  if (sha) q.set('s', sha)
  return `${SITE}/api/feedback/action?${q}`
}

module.exports = { ACTIONS, sign, verify, actionUrl }
