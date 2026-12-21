// node --test tests/js/*.test.js
const test = require('node:test')
const assert = require('node:assert')

const limits = require('../../lib/server/plan-limits')

// A Mongo stand-in that keeps the row_usage counters in memory.
function memoryDb() {
  const docs = new Map()
  return {
    docs,
    collection: () => ({
      createIndex: async () => {},
      findOne: async ({ _id }) => docs.get(_id) || null,
      updateOne: async ({ _id }, update) => {
        const doc = docs.get(_id) || { _id, count: 0 }
        doc.count += update.$inc.count
        docs.set(_id, doc)
        return { modifiedCount: 1 }
      },
    }),
  }
}

const free = { id: 'f', entitled: false }
const pro = { id: 'p', entitled: true }
const legacy = { id: 'l', entitled: true, legacyLimits: true }

test('daily allowance: 5 free, 100 Pro, 500 for a subscriber who kept the old plan', () => {
  assert.strictEqual(limits.dailyLimit(free), 5)
  assert.strictEqual(limits.dailyLimit(pro), 100)
  assert.strictEqual(limits.dailyLimit(legacy), 500)
  assert.strictEqual(limits.dailyLimit(null), 5)
})

test('the legacy flag is worthless without an active plan', () => {
  assert.strictEqual(limits.dailyLimit({ id: 'x', entitled: false, legacyLimits: true }), 5)
})

test('the monthly row budget shrinks with every charge and stops at zero', async () => {
  const db = memoryDb()
  assert.strictEqual(await limits.rowsLeft(db, pro), limits.PRO_MONTHLY_ROWS)
  await limits.chargeRows(db, pro, limits.PRO_MONTHLY_ROWS - 10)
  assert.strictEqual(await limits.rowsLeft(db, pro), 10)
  await limits.chargeRows(db, pro, 50)
  assert.strictEqual(await limits.rowsLeft(db, pro), 0, 'an overshoot reads as nothing left, never negative')
})

test('a legacy account and a comp key are not budgeted', async () => {
  const db = memoryDb()
  await limits.chargeRows(db, legacy, 50_000)
  assert.strictEqual(await limits.rowsLeft(db, legacy), Infinity)
  assert.strictEqual(await limits.rowsLeft(db, null), Infinity)
  await limits.chargeRows(db, null, 10)
  assert.ok(![...db.docs.keys()].some(k => k.startsWith('null')), 'a comp key writes no counter')
})

test('the budget is per account and per Romanian month', async () => {
  const db = memoryDb()
  await limits.chargeRows(db, pro, limits.PRO_MONTHLY_ROWS)
  assert.strictEqual(await limits.rowsLeft(db, { id: 'other', entitled: true }), limits.PRO_MONTHLY_ROWS)
  assert.ok(db.docs.has(`p:${limits.bucharestMonth()}`))
  assert.match(limits.bucharestMonth(new Date('2026-10-31T22:30:00Z')), /^2026-11$/, 'past midnight in Bucharest is already November')
})

test('the limit message names the budget and when it comes back', () => {
  assert.match(limits.monthlyRowsText(), /3\.000 de firme/)
  assert.match(limits.monthlyRowsText(), /1 ale lunii/)
})
