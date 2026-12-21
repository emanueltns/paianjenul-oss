// node --test tests/js/*.test.js
const test = require('node:test')
const assert = require('node:assert')
const { pastLimit, sleepWait } = require('../../lib/past-limit')

const answer = (status, retryAfter) => ({ status, headers: { get: h => (h === 'Retry-After' ? retryAfter : null) } })
const answers = list => { let i = 0; return async () => list[Math.min(i++, list.length - 1)] }

// Opening one firm spends about five of the free visitor's 30 requests a
// minute. On www the sixth firm in a minute showed "Firma nu a putut fi
// încărcată acum" because the card read the 429 as a missing firm.
test('a throttled firm loads once the limit frees, in steps shorter than Retry-After', async () => {
  const slept = []
  const res = await pastLimit(answers([answer(429, '60'), answer(429, '60'), answer(200)]),
    sleepWait({ times: 6, step: 10, sleep: async ms => { slept.push(ms) } }))
  assert.equal(res.status, 200)
  assert.deepEqual(slept, [10000, 10000])
})

test('the wait gives up after its tries and hands the 429 back', async () => {
  let asked = 0
  const ask = async () => { asked++; return answer(429, '60') }
  const res = await pastLimit(ask, sleepWait({ times: 2, step: 10, sleep: async () => {} }))
  assert.equal(res.status, 429)
  assert.equal(asked, 3)
})

test('opening another firm ends the wait at once', async () => {
  let current = 1
  const slept = []
  const wait = sleepWait({ times: 6, step: 10, before: () => (current === 1 ? undefined : false), sleep: async ms => { slept.push(ms); current = 2 } })
  const res = await pastLimit(answers([answer(429, '60')]), wait)
  assert.equal(res.status, 429)
  assert.deepEqual(slept, [10000])
})

// Each request spends one of the visitor's 30 a minute, so a firm closed
// during the wait must not ask once more when the sleep ends.
test('a load replaced during the sleep sends no further request', async () => {
  let current = 1
  let asked = 0
  const ask = async () => { asked++; return answer(429, '60') }
  const wait = sleepWait({ times: 6, step: 10, before: () => current === 1, sleep: async () => { current = 2 } })
  const res = await pastLimit(ask, wait)
  assert.equal(res.status, 429)
  assert.equal(asked, 1)
})

test('a short Retry-After is kept, and a missing one counts as a minute', async () => {
  const slept = []
  const sleep = async ms => { slept.push(ms) }
  await pastLimit(answers([answer(429, '3'), answer(200)]), sleepWait({ times: 1, step: 10, sleep }))
  await pastLimit(answers([answer(429, null), answer(200)]), sleepWait({ times: 1, step: 60, sleep }))
  assert.deepEqual(slept, [3000, 60000])
})

// Locally a window spent in one burst loaded the firm at +60.6 s, on the
// last of six 10 s retries. The default keeps one step of margin past it.
test('the default wait outlasts a window spent in one burst', async () => {
  let clock = 0
  const freesAt = 60000
  const ask = async () => answer(clock >= freesAt ? 200 : 429, '60')
  const res = await pastLimit(ask, sleepWait({ sleep: async ms => { clock += ms - 1 } }))
  assert.equal(res.status, 200)
  assert.ok(clock <= 70000)
})

test('any other answer passes straight through', async () => {
  for (const status of [200, 404, 500]) {
    const res = await pastLimit(answers([answer(status)]), sleepWait({ times: 1, sleep: async () => assert.fail('slept') }))
    assert.equal(res.status, status)
  }
})
