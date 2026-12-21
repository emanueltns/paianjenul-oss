// node --test tests/js/*.test.js
//
// The figures are the real ANAF filings of these firms as /financials
// returned them on 2026-11-03, cut to the indicators the checks read.
const test = require('node:test')
const assert = require('node:assert')
const { assessRisk } = require('../../lib/risk-analysis')

const filing = (year, values) => ({ year, indicators: Object.entries(values).map(([code, value]) => ({ code, value })) })
const states = (r) => Object.fromEntries(r.checks.map(c => [c.id, c.state]))

test('NORDIS HOTEL 2024: all three checks fire, debts included (I7)', () => {
  const r = assessRisk([
    filing(2024, { I7: 23702413, I13: 7841349, I18: 0, I19: 12151091, I20: 0 }),
    filing(2023, { I7: 100, I13: 0, I18: 0, I19: 0, I20: 0 }),
  ])
  assert.strictEqual(r.hasData, true)
  assert.strictEqual(r.year, 2024)
  assert.strictEqual(r.riskLevel, 'high')
  assert.strictEqual(r.flagged, 3)
  assert.deepStrictEqual(states(r), { 'no-staff': 'flag', loss: 'flag', debts: 'flag' })
  assert.strictEqual(r.checks.find(c => c.id === 'debts').value, '23,7 mil. lei, 302% din cifra de afaceri')
  assert.strictEqual(r.checks.find(c => c.id === 'loss').value, '12,2 mil. lei, 155% din cifra de afaceri')
})

test('the newest filing is read, whatever the order (OMV PETROM, 2025 over 2024)', () => {
  const r = assessRisk([
    filing(2024, { I7: 8682417713, I13: 29692697896, I18: 4143914310, I19: 0, I20: 7207 }),
    filing(2025, { I7: 10502278253, I13: 30828147506, I18: 3067559914, I19: 0, I20: 6701 }),
  ])
  assert.strictEqual(r.year, 2025)
  assert.strictEqual(r.riskLevel, 'clean')
  assert.strictEqual(r.flagged, 0)
  assert.ok(r.checks.every(c => c.state === 'ok'))
  assert.deepStrictEqual(r.figures.map(f => f.value), ['30,8 mld. lei', '3,1 mld. lei', '10,5 mld. lei', '6.701'])
})

test('a profitable one-person firm is clean (DEMOSOFT 2025: 533,8 mii lei, 1 employee)', () => {
  const r = assessRisk([filing(2025, { I7: 59583, I13: 533768, I18: 373752, I19: 0, I20: 1 })])
  assert.strictEqual(r.riskLevel, 'clean')
  assert.deepStrictEqual(states(r), { 'no-staff': 'ok', loss: 'ok', debts: 'ok' })
})

test('a missing employee count is unknown, not zero employees', () => {
  const r = assessRisk([filing(2025, { I7: 10, I13: 2000000, I18: 5, I19: 0 })])
  const s = states(r)
  assert.strictEqual(s['no-staff'], 'unknown')
  assert.strictEqual(r.riskLevel, 'partial')
  assert.strictEqual(r.skipped, 1)
  assert.strictEqual(r.figures.find(f => f.label.startsWith('Angajați')).value, '-')
})

test('no turnover: the share checks cannot run, so they say so instead of "Nu" (NORDIS VIEW 2024)', () => {
  const r = assessRisk([filing(2024, { I7: 8989244, I10: -1987480, I13: 0, I18: 0, I19: 237307, I20: 0 })])
  const byId = Object.fromEntries(r.checks.map(c => [c.id, c]))
  assert.strictEqual(byId.debts.state, 'unknown')
  assert.strictEqual(byId.debts.value, 'Fără cifră de afaceri')
  assert.strictEqual(byId.loss.state, 'unknown')
  assert.strictEqual(byId['no-staff'].state, 'ok')
  assert.strictEqual(r.riskLevel, 'partial')
  assert.strictEqual(r.skipped, 2)
  assert.strictEqual(r.figures.find(f => f.label === 'Datorii').value, '9,0 mil. lei')
})

test('no turnover and nothing owed or lost reads clean, not partial', () => {
  const r = assessRisk([filing(2024, { I7: 0, I13: 0, I18: 0, I19: 0, I20: 0 })])
  assert.strictEqual(r.riskLevel, 'clean')
  assert.strictEqual(r.skipped, 0)
})

test('no filings, an empty year or a bad answer gives no data instead of a clean result', () => {
  assert.deepStrictEqual(assessRisk([]), { hasData: false })
  assert.deepStrictEqual(assessRisk(null), { hasData: false })
  assert.deepStrictEqual(assessRisk([{ year: 2025, indicators: [] }]), { hasData: false })
  const r = assessRisk([{ year: 2025, indicators: [] }, filing(2024, { I7: 0, I13: 0, I18: 0, I19: 0, I20: 0 })])
  assert.strictEqual(r.year, 2024)
})
