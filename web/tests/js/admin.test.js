// node --test tests/js/*.test.js
//
// The operator routes under /api/admin answer only to the key in the
// X-Admin-Key header.
const test = require('node:test')
const assert = require('node:assert')
const admin = require('../../lib/server/admin')

test('the admin key is read from the header only, and an unset key admits nobody', () => {
  const saved = process.env.ADMIN_STATS_KEY
  try {
    process.env.ADMIN_STATS_KEY = 'owner-secret'
    const req = (url, headers = {}) => new Request(url, { headers })
    assert.strictEqual(admin.isAdmin(req('https://x/api/admin/stats', { 'X-Admin-Key': 'owner-secret' })), true)
    assert.strictEqual(admin.isAdmin(req('https://x/api/admin/stats', { 'X-Admin-Key': 'wrong' })), false)
    assert.strictEqual(admin.isAdmin(req('https://x/api/admin/stats?key=owner-secret')), false)
    delete process.env.ADMIN_STATS_KEY
    assert.strictEqual(admin.isAdmin(req('https://x/api/admin/stats', { 'X-Admin-Key': '' })), false)
    assert.strictEqual(admin.isAdmin(req('https://x/api/admin/stats', { 'X-Admin-Key': 'anything' })), false)
  } finally {
    if (saved === undefined) delete process.env.ADMIN_STATS_KEY
    else process.env.ADMIN_STATS_KEY = saved
  }
})
