// What each plan may take, in one place: the daily company allowance the
// assistant tools and API keys share, and the monthly row budget of the bulk
// channels (the assistant list tools and the site's Excel export).
//
// Pro is sized for a person checking partners, not for a script copying the
// register. Accounts flagged `legacyLimits` subscribed while the plan promised
// "500 a day, no monthly cap" and keep exactly that; the flag is set on the
// users row by hand and removed with $unset.

const FREE_DAILY = 5
const PRO_DAILY = 100
const LEGACY_PRO_DAILY = 500
const PRO_MONTHLY_ROWS = 3_000
const ROW_USAGE_TTL_DAYS = 70
const PLANS_URL = 'https://www.paianjenul.ro/pro'

function hasLegacyLimits(user) {
  return !!(user && user.entitled && user.legacyLimits === true)
}

function dailyLimit(user) {
  if (!user || !user.entitled) return FREE_DAILY
  return hasLegacyLimits(user) ? LEGACY_PRO_DAILY : PRO_DAILY
}

function bucharestMonth(now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Bucharest', year: 'numeric', month: '2-digit' }).format(now)
}

let rowIndexEnsured = false
async function rowUsage(db) {
  const col = db.collection('row_usage')
  if (!rowIndexEnsured) {
    await col.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }).catch(() => {})
    rowIndexEnsured = true
  }
  return col
}

// Rows the caller may still take this month. A comp key (no user) and a
// legacy account are not budgeted.
async function rowsLeft(db, user) {
  if (!user || hasLegacyLimits(user)) return Infinity
  const doc = await (await rowUsage(db)).findOne({ _id: `${user.id}:${bucharestMonth()}` })
  return Math.max(0, PRO_MONTHLY_ROWS - (doc?.count || 0))
}

// Charged after the rows are read, so two requests racing on the last few
// hundred rows can overshoot the budget by at most one page or one export.
async function chargeRows(db, user, n) {
  if (!user || !n) return
  await (await rowUsage(db)).updateOne(
    { _id: `${user.id}:${bucharestMonth()}` },
    {
      $inc: { count: n },
      $setOnInsert: { userId: user.id, expiresAt: new Date(Date.now() + ROW_USAGE_TTL_DAYS * 86400_000) },
    },
    { upsert: true }
  )
}

function monthlyRowsText() {
  return `Ai folosit cele ${PRO_MONTHLY_ROWS.toLocaleString('ro-RO')} de firme incluse luna aceasta în liste și exporturi. Limita se reface pe 1 ale lunii (ora României). Planurile sunt descrise pe ${PLANS_URL}`
}

module.exports = {
  FREE_DAILY,
  PRO_DAILY,
  LEGACY_PRO_DAILY,
  PRO_MONTHLY_ROWS,
  hasLegacyLimits,
  dailyLimit,
  bucharestMonth,
  rowsLeft,
  chargeRows,
  monthlyRowsText,
}
