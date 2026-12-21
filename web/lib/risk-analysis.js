// Balance-sheet red flags for one firm, run on demand from the yearly filings
// that /api/anaf/company/:cui/financials returns. Shared by the investigate
// page (import) and the tests (require).
//
// Since 2026-11-03 the data server answers /company/:cui/risk (risk.py: the
// register, ANAF, the courts and the firm's own industry). This is what the
// page runs when that is switched off (flag risk-v2). The few-staff check is
// gone from both: in the back-test it predicted insolvency no better than
// chance (x1.1) and it marked profitable one-person firms as risky.
//
// ANAF publishes the short indicator list I1..I20, where debts are I7. Until
// 2026-11-03 the debts check read I48/I44 from the full form, which this list
// does not have, so it never fired. A missing indicator is unknown, never 0:
// a filing without an employee count must not read as "no employees".

const nf = new Intl.NumberFormat('ro-RO')

function lei(v) {
  const a = Math.abs(v)
  const f = (n) => n.toLocaleString('ro-RO', { maximumFractionDigits: 1, minimumFractionDigits: Math.abs(n) < 100 ? 1 : 0 })
  if (a >= 1e9) return `${f(v / 1e9)} mld. lei`
  if (a >= 1e6) return `${f(v / 1e6)} mil. lei`
  if (a >= 1e3) return `${f(v / 1e3)} mii lei`
  return `${nf.format(v)} lei`
}

const share = (part, whole) => `${nf.format(Math.round((part / whole) * 100))}% din cifra de afaceri`

function latestFiling(years) {
  const filed = (Array.isArray(years) ? years : []).filter(y => Number.isFinite(y?.year) && Array.isArray(y.indicators) && y.indicators.length)
  return filed.reduce((a, b) => (!a || b.year > a.year ? b : a), null)
}

// Each check is 'flag', 'ok' or 'unknown'. Unknown is an indicator it needs
// that is missing, or a share of a turnover of 0 lei: NORDIS VIEW 2024 owes
// 9,0 mil. lei with no turnover, and "Nu" on the debts row would be false.
function check(id, label, severity, needs, test, value, noTurnover = false) {
  if (needs.some(v => v == null)) return { id, label, severity, state: 'unknown', value: 'Lipsă date' }
  if (noTurnover) return { id, label, severity, state: 'unknown', value: 'Fără cifră de afaceri' }
  return test() ? { id, label, severity, state: 'flag', value: value() } : { id, label, severity, state: 'ok', value: 'Nu' }
}

function assessRisk(years) {
  const filing = latestFiling(years)
  if (!filing) return { hasData: false }
  const pick = (code) => {
    const v = filing.indicators.find(i => i.code === code)?.value
    return typeof v === 'number' && Number.isFinite(v) ? v : null
  }
  const revenue = pick('I13')
  const profit = pick('I18')
  const loss = pick('I19')
  const debts = pick('I7')
  const employees = pick('I20')

  const checks = [
    check('no-staff', 'Cifră de afaceri peste 1 mil. lei, fără angajați', 'high', [revenue, employees],
      () => revenue > 1e6 && employees === 0, () => `${lei(revenue)}, 0 angajați`),
    check('loss', 'Pierdere peste jumătate din cifra de afaceri', 'high', [revenue, loss],
      () => loss > 0 && revenue > 0 && loss / revenue > 0.5, () => `${lei(loss)}, ${share(loss, revenue)}`, revenue <= 0 && loss > 0),
    check('debts', 'Datorii peste dublul cifrei de afaceri', 'high', [revenue, debts],
      () => debts > 0 && revenue > 0 && debts / revenue > 2, () => `${lei(debts)}, ${share(debts, revenue)}`, revenue <= 0 && debts > 0),
  ]
  const flagged = checks.filter(c => c.state === 'flag')
  const skipped = checks.filter(c => c.state === 'unknown').length
  // 'partial': nothing fired, but a check could not run, so "no signals"
  // would claim more than was checked.
  const riskLevel = flagged.length ? 'high' : skipped ? 'partial' : 'clean'
  const net = profit == null && loss == null ? null : (profit || 0) - (loss || 0)
  return {
    hasData: true,
    year: filing.year,
    riskLevel,
    flagged: flagged.length,
    skipped,
    checks,
    figures: [
      { label: 'Cifră de afaceri', value: revenue == null ? '-' : lei(revenue) },
      { label: 'Rezultat net', value: net == null ? '-' : lei(net) },
      { label: 'Datorii', value: debts == null ? '-' : lei(debts) },
      { label: 'Angajați (medie)', value: employees == null ? '-' : nf.format(employees) },
    ],
  }
}

module.exports = { assessRisk }
