// node --test tests/js/*.test.js
const test = require('node:test')
const assert = require('node:assert')
const { buildSnapshot, diffSnapshots } = require('../../lib/server/watchlist')

const firm = administrators => ({ name: 'EXEMPLU SRL', onrcStatusLabel: 'În funcțiune', administrators })

test('an administrator hidden on request is not mailed out as having left', () => {
  const prev = buildSnapshot(firm([{ name: 'ANA ASCUNSA', role: 'Administrator' }, { name: 'ION POPESCU', role: 'Asociat' }]))
  const next = buildSnapshot(firm([{ name: null, role: 'Administrator', hidden: true }, { name: 'ION POPESCU', role: 'Asociat' }]))
  assert.deepStrictEqual(diffSnapshots(prev, next), [])
})

test('a snapshot never stores a hidden name, even when the answer carries one', () => {
  const snap = buildSnapshot(firm([{ name: 'ANA ASCUNSA', role: 'Administrator', hidden: true }]))
  assert.ok(!JSON.stringify(snap).includes('ASCUNSA'))
  assert.deepStrictEqual(snap.hiddenRoles, ['Administrator'])
})

test('a real departure under another role is still reported', () => {
  const prev = buildSnapshot(firm([{ name: 'ANA ASCUNSA', role: 'Administrator' }, { name: 'ION POPESCU', role: 'Asociat' }]))
  const next = buildSnapshot(firm([{ name: null, role: 'Administrator', hidden: true }]))
  const [change] = diffSnapshots(prev, next)
  assert.deepStrictEqual(change.removed, [{ name: 'ION POPESCU', role: 'Asociat' }])
  assert.deepStrictEqual(change.added, [])
})

// Owner, 2026-11-12: a sole trader shows the county alone. The sweep reads the
// data API itself, so the snapshot is where its seat has to stop.
test('a watched sole trader has no seat in the snapshot and none in an alert', () => {
  const pfa = address => ({
    name: 'POP ANA PERSOANĂ FIZICĂ AUTORIZATĂ', legalForm: 'PFA', onrcStatusLabel: 'În funcțiune', address, administrators: [],
  })
  assert.strictEqual(buildSnapshot(pfa('Sat Exemplu, Comuna Nereala, Neamţ')).address, null)
  // A row saved with the seat before the change says nothing afterwards.
  const saved = { ...buildSnapshot(pfa(null)), address: 'Sat Exemplu, Comuna Nereala, Neamţ' }
  assert.deepStrictEqual(diffSnapshots(saved, buildSnapshot(pfa('Sat Altul, Comuna Nereala, Neamţ'))), [])
  // Its other changes still reach the watcher.
  const struck = buildSnapshot({ ...pfa('Sat Exemplu, Comuna Nereala, Neamţ'), onrcStatusLabel: 'Radiată' })
  assert.deepStrictEqual(diffSnapshots(saved, struck).map(c => c.field), ['status'])
})

test('a watched company still reports a moved seat', () => {
  const srl = address => ({ name: 'EXEMPLU SRL', legalForm: 'SRL', onrcStatusLabel: 'În funcțiune', address, administrators: [] })
  const [change] = diffSnapshots(buildSnapshot(srl('Str. Livezii 4, Piatra Neamţ')), buildSnapshot(srl('Str. Nouă 9, Roman')))
  assert.strictEqual(change.field, 'address')
  assert.strictEqual(change.after, 'Str. Nouă 9, Roman')
})
