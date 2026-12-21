// node --test tests/js/*.test.js
//
// Saved investigations by id: the owner reads and changes, rows from before
// accounts existed open only for the operator, everyone else gets a 404.
const test = require('node:test')
const assert = require('node:assert')
const { access } = require('../../lib/server/investigations')

const ANA = { id: 'u-ana' }
const BOB = { id: 'u-bob' }
const owned = { id: 'i1', ownerId: ANA.id }
const legacy = { id: 'i0', name: 'old' }

test('a missing row is none for everyone', () => {
  assert.strictEqual(access(null, ANA, true), 'none')
})

test('an owned row belongs to its owner only, the operator included', () => {
  assert.strictEqual(access(owned, ANA, false), 'owner')
  assert.strictEqual(access(owned, BOB, false), 'none')
  assert.strictEqual(access(owned, null, false), 'none')
  assert.strictEqual(access(owned, null, true), 'none')
})

test('a row with no owner no longer opens for a visitor or an account', () => {
  assert.strictEqual(access(legacy, null, false), 'none')
  assert.strictEqual(access(legacy, ANA, false), 'none')
})

test('the operator reads a row with no owner but cannot change it', () => {
  assert.strictEqual(access(legacy, null, true), 'read')
})
