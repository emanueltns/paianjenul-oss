// node --test tests/js/*.test.js
//
// Newsletter consent: nobody is subscribed without a consent the form really
// shows, and the subscriber row keeps when, which text and which form.
const test = require('node:test')
const assert = require('node:assert')
const { CONSENT_TEXT, consentText, consentRecord } = require('../../lib/newsletter-consent')
const newsletter = require('../../lib/server/newsletter')

const NOW = new Date('2026-10-26T10:00:00Z')

test('a ticked box with the text the form shows gives a consent record', () => {
  const text = consentText('email-gate')
  assert.deepStrictEqual(
    consentRecord({ source: 'email-gate', newsletter: true, consentText: text }, NOW),
    { at: NOW, text, source: 'email-gate' })
})

test('an unticked box, or no box at all, subscribes nobody', () => {
  const text = consentText('landing-teams', 'ro')
  assert.strictEqual(consentRecord({ source: 'landing-teams', newsletter: false, consentText: text }, NOW), null)
  assert.strictEqual(consentRecord({ source: 'landing-teams', consentText: text }, NOW), null)
  assert.strictEqual(consentRecord({ source: 'email-gate' }, NOW), null)
  assert.strictEqual(consentRecord({ source: 'landing', newsletter: 'true', consentText: consentText('landing') }, NOW), null)
})

test('a text the form does not show, or a form that has no consent, is refused', () => {
  assert.strictEqual(consentRecord({ source: 'email-gate', newsletter: true, consentText: 'Da' }, NOW), null)
  assert.strictEqual(consentRecord({ source: 'email-gate', newsletter: true, consentText: consentText('landing') }, NOW), null)
  assert.strictEqual(consentRecord({ source: 'popup', newsletter: true, consentText: consentText('landing') }, NOW), null)
})

test('each language of a form is accepted, and an unknown language falls back to Romanian', () => {
  assert.ok(consentRecord({ source: 'landing', newsletter: true, consentText: consentText('landing', 'en') }, NOW))
  assert.strictEqual(consentText('email-gate', 'en'), CONSENT_TEXT['email-gate'].ro)
  assert.strictEqual(consentText('nope'), null)
})

test('the email gate and the Teams form ask in their own words, never as part of another action', () => {
  for (const source of ['email-gate', 'landing-teams']) {
    for (const text of Object.values(CONSENT_TEXT[source])) {
      assert.match(text, /(noutăți|what is new)/)
      assert.match(text, /(dezabona|unsubscribe)/)
    }
  }
})

function fakeDb({ existing = null } = {}) {
  const calls = []
  return {
    calls,
    collection: name => ({
      createIndex: async () => 'email_1',
      insertOne: async doc => {
        calls.push({ op: 'insertOne', name, doc })
        if (existing) throw Object.assign(new Error('E11000 duplicate key'), { code: 11000 })
        return { insertedId: 'x' }
      },
      updateOne: async (filter, update) => { calls.push({ op: 'updateOne', name, filter, update }); return { modifiedCount: 1 } },
    }),
  }
}

test('a new subscriber row carries its consent record', async () => {
  const db = fakeDb()
  const consent = { at: NOW, text: consentText('landing'), source: 'landing' }
  assert.strictEqual(await newsletter.subscribe(db, 'ana@example.com', consent), 'subscribed')
  assert.deepStrictEqual(db.calls[0].doc, { email: 'ana@example.com', subscribedAt: NOW, source: 'landing', consent })
})

test('an address already on the list gets a record only if it had none', async () => {
  const db = fakeDb({ existing: true })
  const consent = { at: NOW, text: consentText('email-gate'), source: 'email-gate' }
  assert.strictEqual(await newsletter.subscribe(db, 'ana@example.com', consent), 'already')
  const update = db.calls.find(c => c.op === 'updateOne')
  assert.deepStrictEqual(update.filter, { email: 'ana@example.com', consent: { $exists: false } })
  assert.deepStrictEqual(update.update, { $set: { consent } })
})
