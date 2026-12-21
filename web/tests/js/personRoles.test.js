// node --test tests/js/*.test.js
//
// The role strings below are the register's own values as the API returns
// them (Python capitalize() of the ONRC CALITATE column, 2026-10-25 count).
const test = require('node:test')
const assert = require('node:assert')
const { isProxyRole, isPlaceholderPerson } = require('../../lib/person-roles')

test('representatives and court-appointed roles are proxies', () => {
  for (const role of [
    'Reprezentant al persoanei juridice', 'Reprezentant administrator persoana juridica',
    'Lichidator', 'Lichidator provizoriu', 'Lichidator judiciar', 'Lichidator judiciar provizoriu',
    'Administrator judiciar', 'Administrator judiciar provizoriu', 'Administrator concordatar',
    'LICHIDATOR JUDICIAR', '  reprezentant  al persoanei   juridice ',
  ]) assert.ok(isProxyRole(role), role)
})

test('people who run the firm are never proxies', () => {
  for (const role of [
    'Administrator', 'Administrator si reprezentant', 'Administrator si conducator',
    'Administrator special', 'Administrator provizoriu', 'Director general unic',
    'Membru în consiliul de supraveghere', 'Membru în directorat', 'Reprezentant legal',
    'Mandatar', 'Titular', 'asociat', '', null, undefined,
  ]) assert.ok(!isProxyRole(role), String(role))
})

test('register placeholders are not people', () => {
  for (const name of ['FARA REPREZENTANT', 'FĂRĂ REPREZENTANT', 'Lipsa nume reprezentant', 'NU ARE', '-', '.', 'X', '', null])
    assert.ok(isPlaceholderPerson(name), String(name))
})

test('real names, including short and diacritic ones, are people', () => {
  for (const name of ['POPESCU ION', 'FARA NICOLAE', 'FARAUANU ION-VASILE', 'NUARE ANA', 'LI NA', 'CONSENSUS OMNIUM IPURL'])
    assert.ok(!isPlaceholderPerson(name), name)
})

// Owner, 2026-11-02: a person who objected sits on the network graph as their
// initials, Pro or not, and one objector is never linked across firms.
const { shownName, hiddenPersonId } = require('../../lib/person-roles')

test('a node shows the name, else the initials an objector keeps', () => {
  assert.strictEqual(shownName({ name: 'POPESCU ION', role: 'Administrator' }), 'POPESCU ION')
  assert.strictEqual(shownName({ name: null, initials: 'M. D. E.', hidden: true }), 'M. D. E.')
  assert.strictEqual(shownName({ name: null, hidden: true }), '')
  assert.strictEqual(shownName(undefined), '')
})

test('each objector gets a node of their own, per firm', () => {
  assert.notStrictEqual(hiddenPersonId(87654321, 0), hiddenPersonId(87654321, 1))
  assert.notStrictEqual(hiddenPersonId(87654321, 0), hiddenPersonId(12345678, 0))
  assert.ok(hiddenPersonId(87654321, 0).startsWith('person-h-'))
})
