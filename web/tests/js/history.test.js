// node --test tests/js/*.test.js
//
// The spoken answer of the company_history tool. These pin that months come
// newest first with their Romanian names, that a quiet month names only what
// was compared, that every change kind reads as a sentence, and that a person
// hidden on request is read out with no name. Names and ids are made up.
const test = require('node:test')
const assert = require('node:assert')
const { historyText, monthText, changeText, monthLabel, isPartial } = require('../../lib/server/history')

const PEOPLE = ['administrators', 'status']
const ALL = ['administrators', 'status', 'name', 'address', 'caen', 'legalForm']

const answer = {
  cui: 12345678,
  name: 'EXEMPLU TEST SRL',
  reg: 'J40/1/2020',
  months: [
    { month: '2026-11', asOf: '2026-11-10', current: true, baseline: false, compared: ALL, changes: [
      { field: 'name', from: 'EXEMPLU SRL', to: 'EXEMPLU TEST SRL' },
      { field: 'caen', from: null, to: '6201' },
    ] },
    { month: '2026-10', asOf: '2026-10-24', current: false, baseline: false, compared: PEOPLE, changes: [] },
    { month: '2026-09', asOf: '2026-09-10', current: false, baseline: false, compared: PEOPLE, changes: [
      { field: 'administrators', change: 'added', name: 'POP ANA', role: 'Administrator' },
      { field: 'administrators', change: 'removed', name: 'ION VASILE', role: 'Administrator' },
      { field: 'status', from: 'În funcțiune', to: 'Dizolvare' },
    ] },
    { month: '2026-08', asOf: '2026-08-25', current: false, baseline: true, compared: [], changes: [] },
  ],
}

test('months read newest first with their names, dates and the source', () => {
  const lines = historyText(answer).split('\n')
  assert.strictEqual(lines[0], 'EXEMPLU TEST SRL (CUI 12345678): ce s-a schimbat în registrul comerțului, lună de lună, cea mai recentă prima.')
  assert.match(lines[1], /^- noiembrie 2026 \(date ONRC din 10\.11\.2026, luna curentă\): Denumirea se schimbă din „EXEMPLU SRL” în „EXEMPLU TEST SRL”; CAEN-ul principal se schimbă din necompletat în „6201”\.$/)
  assert.strictEqual(lines[3], '- septembrie 2026 (date ONRC din 10.09.2026): intră POP ANA (Administrator); iese ION VASILE (Administrator); Starea se schimbă din „În funcțiune” în „Dizolvare”.')
  assert.strictEqual(lines[4], '- august 2026 (date ONRC din 25.08.2026): prima lună din istoric, punctul de pornire.')
  assert.strictEqual(lines[lines.length - 1], 'Sursa: registrul comerțului (ONRC), arhiva lunară paianjenul.ro. Fișa completă: https://www.paianjenul.ro/investigate?cui=12345678')
})

test('a quiet month names only the fields that were compared', () => {
  assert.strictEqual(monthText(answer.months[1]), 'octombrie 2026 (date ONRC din 24.10.2026): nicio schimbare la administratori și stare.')
  assert.strictEqual(monthText({ ...answer.months[1], compared: ALL }),
    'octombrie 2026 (date ONRC din 24.10.2026): nicio schimbare la administratori, stare, denumire, sediu, CAEN și formă juridică.')
})

test('the note on uncompared fields appears only when a month lacked some', () => {
  assert.match(historyText(answer), /O lună se compară cu cea anterioară doar pe ce au păstrat amândouă/)
  const full = { ...answer, months: [answer.months[0], answer.months[3]] }
  assert.doesNotMatch(historyText(full), /se compară cu cea anterioară doar/)
})

test('a month compared on nothing says so instead of claiming no change', () => {
  const blind = { month: '2026-10', asOf: '2026-10-24', baseline: false, compared: [], changes: [] }
  assert.strictEqual(monthText(blind), 'octombrie 2026 (date ONRC din 24.10.2026): nu am putut compara această lună cu cea anterioară.')
  assert.strictEqual(isPartial(blind), true)
  assert.strictEqual(isPartial({ ...blind, compared: ['administrators', 'name', 'address', 'caen', 'legalForm'] }), true)
  assert.strictEqual(isPartial({ ...blind, compared: ALL }), false)
  assert.strictEqual(isPartial({ ...blind, compared: ['registry'] }), false)
  assert.strictEqual(isPartial(answer.months[3]), false)
})

test('a person hidden on request is read out by initials, never by name', () => {
  const hidden = { field: 'administrators', name: null, initials: 'M. D. E.', hidden: true }
  const old = { field: 'administrators', name: null, hidden: true }
  assert.strictEqual(changeText({ ...old, change: 'added', role: 'Administrator' }), 'intră o persoană ascunsă la cerere (Administrator)')
  assert.strictEqual(changeText({ ...hidden, change: 'added', role: 'Administrator' }), 'intră M. D. E. (Administrator)')
  assert.strictEqual(changeText({ ...hidden, change: 'removed', role: 'Asociat' }), 'iese M. D. E. (Asociat)')
  assert.strictEqual(changeText({ ...hidden, change: 'role', from: 'Asociat', to: 'Administrator' }),
    'M. D. E. trece din Asociat în Administrator')
  const month = { month: '2026-09', asOf: '2026-09-10', baseline: false, compared: PEOPLE, changes: [
    { ...hidden, change: 'added', role: 'Administrator' },
    { field: 'administrators', change: 'removed', name: 'ION VASILE', personKey: 'k1', role: 'Administrator' },
  ] }
  const text = historyText({ ...answer, months: [month] })
  assert.match(text, /intră M\. D\. E\. \(Administrator\); iese ION VASILE \(Administrator\)\./)
  assert.doesNotMatch(text, /null|undefined/)
})

test('role changes and registry events read as sentences', () => {
  assert.strictEqual(changeText({ field: 'administrators', change: 'role', name: 'POP ANA', from: 'Asociat', to: 'Administrator' }),
    'POP ANA trece din Asociat în Administrator')
  assert.strictEqual(changeText({ field: 'registry', change: 'appeared' }), 'apare pentru prima dată în registru')
  assert.strictEqual(changeText({ field: 'address', from: 'Str. A 1, Cluj', to: null }), 'Sediul se schimbă din „Str. A 1, Cluj” în necompletat')
})

test('an answer with no months says so instead of an empty list', () => {
  assert.strictEqual(historyText({ cui: 12345678, months: [] }), 'Nu am istoric lunar pentru CUI 12345678.')
  assert.strictEqual(monthLabel('2026-13'), '2026-13')
})
