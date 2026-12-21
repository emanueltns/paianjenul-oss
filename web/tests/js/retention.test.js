// node --test tests/js/*.test.js
//
// Retention: the TTL periods of the retention schedule, set idempotently on
// start, and an existing index on the same field changed in place.
const test = require('node:test')
const assert = require('node:assert')
const retention = require('../../lib/server/retention')

const DAY = 86400

function fakeDb({ conflictOn = [], failOn = [] } = {}) {
  const calls = []
  return {
    calls,
    collection: name => ({
      createIndex: async (keys, opts) => {
        calls.push({ op: 'createIndex', name, keys, opts })
        if (failOn.includes(name)) throw Object.assign(new Error('not authorized'), { code: 13 })
        if (conflictOn.includes(name)) throw Object.assign(new Error('Index already exists with different options'), { code: 85 })
        return `${Object.keys(keys)[0]}_1`
      },
    }),
    command: async cmd => { calls.push({ op: 'command', cmd }); return { ok: 1 } },
  }
}

const periodOf = (collection) => retention.TTL_INDEXES.find(t => t.collection === collection)

test('the retention periods match the schedule', () => {
  assert.deepStrictEqual(periodOf('search_events'), { collection: 'search_events', field: 'ts', days: 90 })
  assert.deepStrictEqual(periodOf('visitors'), { collection: 'visitors', field: 'lastSeen', days: 396 })
  assert.strictEqual(periodOf('feedback').days, 730)
  assert.strictEqual(periodOf('leads').days, 730)
  assert.strictEqual(periodOf('ad_requests').days, 730)
})

test('an index is created on the date field with the period in seconds', async () => {
  const db = fakeDb()
  assert.strictEqual(await retention.ensureTtlIndex(db, periodOf('search_events')), 'created')
  assert.deepStrictEqual(db.calls[0], { op: 'createIndex', name: 'search_events', keys: { ts: 1 }, opts: { expireAfterSeconds: 90 * DAY } })
})

test('an existing index on the field with other options is changed in place, not dropped', async () => {
  const db = fakeDb({ conflictOn: ['visitors'] })
  assert.strictEqual(await retention.ensureTtlIndex(db, periodOf('visitors')), 'modified')
  assert.deepStrictEqual(db.calls[1].cmd, {
    collMod: 'visitors', index: { keyPattern: { lastSeen: 1 }, expireAfterSeconds: 396 * DAY },
  })
})

test('any other index error is not swallowed by the collMod fallback', async () => {
  const db = fakeDb({ failOn: ['leads'] })
  await assert.rejects(retention.ensureTtlIndex(db, periodOf('leads')), err => err.code === 13)
  assert.ok(!db.calls.some(c => c.op === 'command'))
})

test('startup sets every index once, and one failure neither throws nor stops the rest', async () => {
  const db = fakeDb({ failOn: ['feedback'] })
  const errors = []
  const origError = console.error
  console.error = (...args) => errors.push(args.join(' '))
  try {
    const first = await retention.ensureRetentionIndexes(db)
    const second = await retention.ensureRetentionIndexes(db)
    assert.strictEqual(first, second)
    assert.strictEqual(db.calls.filter(c => c.op === 'createIndex').length, retention.TTL_INDEXES.length)
    assert.strictEqual(first.filter(r => r === 'failed').length, 1)
    assert.ok(errors.some(e => e.includes('feedback.createdAt')))
  } finally {
    console.error = origError
  }
})
