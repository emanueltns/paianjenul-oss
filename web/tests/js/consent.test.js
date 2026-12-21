// node --test tests/js/*.test.js
//
// Cookie consent: the visitor id exists only after "Accept toate", a
// withdrawal removes it, and choices saved under the old values still count.
const test = require('node:test')
const assert = require('node:assert')

function memoryStorage() {
  const m = new Map()
  return {
    getItem: k => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => m.set(k, String(v)),
    removeItem: k => m.delete(k),
    clear: () => m.clear(),
  }
}

const events = []
globalThis.localStorage = memoryStorage()
globalThis.sessionStorage = memoryStorage()
globalThis.window = {
  dispatchEvent: e => events.push(e),
  addEventListener: () => {},
  removeEventListener: () => {},
}
globalThis.CustomEvent ??= class extends Event { constructor(type, init) { super(type); this.detail = init?.detail } }

const load = () => import('../../lib/consent.js')

test.beforeEach(() => { localStorage.clear(); sessionStorage.clear(); events.length = 0 })

test('no choice yet: no visitor id is created', async () => {
  const c = await load()
  assert.strictEqual(c.readConsent(), null)
  assert.strictEqual(c.getVid(), null)
  assert.strictEqual(localStorage.getItem(c.VID_KEY), null)
})

test('"Doar necesare" is stored as necessary and creates no id', async () => {
  const c = await load()
  c.saveConsent('necessary')
  assert.strictEqual(localStorage.getItem(c.CONSENT_KEY), 'necessary')
  assert.strictEqual(c.getVid(), null)
  assert.strictEqual(localStorage.getItem(c.VID_KEY), null)
})

test('"Accept toate" creates one stable id', async () => {
  const c = await load()
  c.saveConsent('all')
  const vid = c.getVid()
  assert.match(vid, /^[0-9a-f-]{36}$/)
  assert.strictEqual(c.getVid(), vid)
})

test('withdrawing removes the persistent and the per-tab ids and tells the page', async () => {
  const c = await load()
  c.saveConsent('all')
  c.getVid()
  sessionStorage.setItem(c.SID_KEY, 'tab-1')
  c.saveConsent('necessary')
  assert.strictEqual(localStorage.getItem(c.VID_KEY), null)
  assert.strictEqual(sessionStorage.getItem(c.SID_KEY), null)
  assert.strictEqual(events.at(-1).detail, 'necessary')
})

test('choices saved before the rename keep their meaning', async () => {
  const c = await load()
  localStorage.setItem(c.CONSENT_KEY, 'granted')
  assert.strictEqual(c.readConsent(), 'all')
  localStorage.setItem(c.CONSENT_KEY, 'denied')
  assert.strictEqual(c.readConsent(), 'necessary')
  assert.strictEqual(c.getVid(), null)
  localStorage.setItem(c.CONSENT_KEY, 'something-else')
  assert.strictEqual(c.readConsent(), null)
})
