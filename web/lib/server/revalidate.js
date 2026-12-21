// On-demand revalidation of /firma pages for the suppression CLI
// (pj-suppress in paianjenul-api). A hidden firm or administrator must leave
// the cached page at once, not when the week-long ISR window runs out.
//
// handle() is pure over (header, body text, revalidate function) so the test
// drives it without Next; app/api/internal/revalidate/route.js wraps it.
const crypto = require('crypto')

const MAX_BODY = 64 * 1024
const MAX_PATHS = 500
const FIRM_PATH = /^\/firma\/[^/?#\s]+$/

// Both sides are hashed first: timingSafeEqual needs equal lengths, and
// comparing digests leaks neither the secret nor its length.
const digest = s => crypto.createHash('sha256').update(String(s)).digest()

function handle({ header, bodyText, revalidate, secret = process.env.REVALIDATE_SECRET }) {
  if (!secret) return { status: 503, body: { success: false, error: 'not configured' } }
  if (typeof header !== 'string' || !crypto.timingSafeEqual(digest(header), digest(secret))) {
    return { status: 401, body: { success: false, error: 'unauthorized' } }
  }
  if (typeof bodyText !== 'string' || bodyText.length > MAX_BODY) {
    return { status: 413, body: { success: false, error: 'body too large' } }
  }
  let paths
  try { paths = JSON.parse(bodyText).paths } catch { paths = null }
  if (!Array.isArray(paths) || !paths.length || paths.length > MAX_PATHS) {
    return { status: 400, body: { success: false, error: `paths: an array of 1 to ${MAX_PATHS} /firma/ paths` } }
  }
  const revalidated = []
  const skipped = []
  for (const p of paths) {
    if (typeof p === 'string' && FIRM_PATH.test(p)) {
      revalidate(p)
      revalidated.push(p)
    } else {
      skipped.push(p)
    }
  }
  return { status: 200, body: { success: true, revalidated, skipped } }
}

module.exports = { handle, MAX_PATHS }
