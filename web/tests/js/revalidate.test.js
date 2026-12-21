// node --test tests/js/*.test.js
const test = require('node:test')
const assert = require('node:assert')
const { handle, MAX_PATHS } = require('../../lib/server/revalidate')

const SECRET = 'test-revalidate-secret-0123456789'

// Explicit keys win, so `{ secret: undefined }` really means unset.
function call(opts = {}) {
  const { header, body, secret } = { header: SECRET, body: { paths: ['/firma/1590082-OMV-PETROM-SA'] }, secret: SECRET, ...opts }
  const done = []
  const out = handle({
    header,
    bodyText: typeof body === 'string' ? body : JSON.stringify(body),
    revalidate: p => done.push(p),
    secret,
  })
  return { ...out, done }
}

test('answers 503 and revalidates nothing while REVALIDATE_SECRET is unset', () => {
  for (const secret of [undefined, '']) {
    const out = call({ secret })
    assert.strictEqual(out.status, 503)
    assert.deepStrictEqual(out.done, [])
  }
})

test('reads the secret from the environment by default', () => {
  const saved = process.env.REVALIDATE_SECRET
  delete process.env.REVALIDATE_SECRET
  try {
    assert.strictEqual(handle({ header: SECRET, bodyText: '{}', revalidate: () => {} }).status, 503)
    process.env.REVALIDATE_SECRET = SECRET
    const done = []
    const out = handle({ header: SECRET, bodyText: JSON.stringify({ paths: ['/firma/1'] }), revalidate: p => done.push(p) })
    assert.strictEqual(out.status, 200)
    assert.deepStrictEqual(done, ['/firma/1'])
  } finally {
    if (saved === undefined) delete process.env.REVALIDATE_SECRET
    else process.env.REVALIDATE_SECRET = saved
  }
})

test('answers 401 to a missing, wrong or prefix secret and revalidates nothing', () => {
  for (const header of [null, undefined, '', 'wrong', SECRET.slice(0, -1), `${SECRET}x`, ` ${SECRET}`]) {
    const out = call({ header })
    assert.strictEqual(out.status, 401, String(header))
    assert.deepStrictEqual(out.done, [])
  }
})

test('revalidates /firma/ paths only and reports the rest as skipped', () => {
  const paths = ['/firma/1590082-OMV-PETROM-SA', '/firma/38000001', '/', '/investigate', '/firma/', '/firma/1/x', 'firma/2', 42, null]
  const out = call({ body: { paths } })
  assert.strictEqual(out.status, 200)
  assert.deepStrictEqual(out.done, ['/firma/1590082-OMV-PETROM-SA', '/firma/38000001'])
  assert.deepStrictEqual(out.body, { success: true, revalidated: out.done, skipped: ['/', '/investigate', '/firma/', '/firma/1/x', 'firma/2', 42, null] })
})

test('refuses a body that is not a list of paths', () => {
  for (const body of ['not json', '{}', JSON.stringify({ paths: [] }), JSON.stringify({ paths: '/firma/1' }),
    JSON.stringify({ paths: Array(MAX_PATHS + 1).fill('/firma/1') })]) {
    const out = call({ body })
    assert.strictEqual(out.status, 400, body.slice(0, 40))
    assert.deepStrictEqual(out.done, [])
  }
  assert.strictEqual(call({ body: 'x'.repeat(70 * 1024) }).status, 413)
})
