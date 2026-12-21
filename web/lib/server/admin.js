// The owner's key for /admin and every /api/admin route. It travels in the
// X-Admin-Key header and never in the URL, where Cloudflare and server logs
// would keep a copy (report item B12).
const crypto = require('crypto')

const ADMIN_HEADER = 'x-admin-key'

function digest(value) {
  return crypto.createHash('sha256').update(String(value)).digest()
}

// Unset ADMIN_STATS_KEY means no operator at all, not an open door.
function isAdmin(request) {
  const expected = process.env.ADMIN_STATS_KEY
  const given = request.headers.get(ADMIN_HEADER)
  if (!expected || !given) return false
  return crypto.timingSafeEqual(digest(given), digest(expected))
}

module.exports = { ADMIN_HEADER, isAdmin }
