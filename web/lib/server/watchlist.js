// Watchlist: the companies a Pro account asked to be told about, the snapshot
// each one was last seen in, and the pure function that turns two snapshots
// into a human-readable list of changes.
//
// The diff is deliberately pure and Mongo-free: the monthly sweep in
// scripts/paianjenul-watch.js and the API route both call it, and it can be
// tested with two plain objects.
const crypto = require('crypto')
const { isSoleTrader } = require('./sole-trader-seat')

const MAX_WATCHES_PRO = 100

let indexesEnsured = false

async function ensureIndexes(db) {
  if (indexesEnsured) return
  await Promise.all([
    // One row per account per company: watching the same CUI twice is a
    // duplicate alert, not a second subscription.
    db.collection('watchlists').createIndex({ userId: 1, cui: 1 }, { unique: true }),
    db.collection('watchlists').createIndex({ userId: 1, createdAt: -1 }),
  ]).catch(() => {})
  indexesEnsured = true
}

// ── Snapshot ─────────────────────────────────────────────────────────────

// The fields worth telling someone about, pulled out of the upstream company
// record. Everything else in that payload (coordinates, geo precision) either
// derives from these or moves for reasons that are not company events.
function buildSnapshot(company) {
  if (!company) return null
  const rows = company.administrators || []
  const admins = rows
    .filter(a => !a.hidden)
    .map(a => ({ name: String(a.name || '').trim(), role: String(a.role || '').trim() }))
    .filter(a => a.name)
  // Sorted so an upstream reordering of the same people is not a change.
  admins.sort((a, b) => a.name.localeCompare(b.name, 'ro'))
  const hiddenRoles = rows.filter(a => a.hidden).map(a => String(a.role || '').trim())
  return {
    name: company.name || null,
    status: company.onrcStatusLabel || null,
    legalForm: company.legalForm || null,
    caenCode: company.caenCode || null,
    // No seat for a sole trader: the sweep reads the data API itself, and an
    // alert would quote the old and the new seat in full. An empty value is
    // never reported, so a row saved with a seat before 2026-11-12 goes quiet.
    address: isSoleTrader(company) ? null : (company.address || null),
    administrators: admins,
    ...(hiddenRoles.length ? { hiddenRoles } : {}),
    capturedAt: new Date(),
  }
}

// ── Diff ─────────────────────────────────────────────────────────────────

// Order matters: this is the order the email renders, most consequential
// first. `severity` drives the colour of the row, not whether it is sent.
const SCALAR_FIELDS = [
  { key: 'status', label: 'Stare firmă', severity: 'high' },
  { key: 'name', label: 'Denumire', severity: 'medium' },
  { key: 'address', label: 'Sediu social', severity: 'medium' },
  { key: 'legalForm', label: 'Formă juridică', severity: 'low' },
  { key: 'caenCode', label: 'Cod CAEN', severity: 'low' },
]

function norm(value) {
  return value === null || value === undefined ? '' : String(value).trim()
}

function adminKey(a) {
  return `${norm(a.name).toLowerCase()}|${norm(a.role).toLowerCase()}`
}

// An administrator who objected (pj-suppress) stays on the board with the name
// withheld; reporting them as gone would mail out the name we were asked to hide.
function withoutHiddenRoles(removed, hiddenRoles = []) {
  const left = hiddenRoles.map(r => norm(r).toLowerCase())
  return removed.filter(a => {
    const i = left.indexOf(norm(a.role).toLowerCase())
    if (i === -1) return true
    left.splice(i, 1)
    return false
  })
}

// Two snapshots in, a list of changes out. An empty list means nothing moved
// and no email is owed.
function diffSnapshots(prev, next) {
  if (!prev || !next) return []
  const changes = []

  for (const field of SCALAR_FIELDS) {
    const before = norm(prev[field.key])
    const after = norm(next[field.key])
    // A value that disappears upstream is a gap in the dump, not a company
    // event, so silence beats a false "sediu social a dispărut" alert.
    if (before === after || !after) continue
    changes.push({
      field: field.key,
      label: field.label,
      severity: field.severity,
      before: before || null,
      after,
    })
  }

  const prevAdmins = prev.administrators || []
  const nextAdmins = next.administrators || []
  // Both sides empty happens for firms whose reps never made it into the
  // dump; treating that as "everyone left" would alert on our own data gap.
  if (prevAdmins.length || nextAdmins.length) {
    const prevKeys = new Set(prevAdmins.map(adminKey))
    const nextKeys = new Set(nextAdmins.map(adminKey))
    const added = nextAdmins.filter(a => !prevKeys.has(adminKey(a)))
    const removed = withoutHiddenRoles(prevAdmins.filter(a => !nextKeys.has(adminKey(a))), next.hiddenRoles)
    if (added.length || removed.length) {
      changes.push({
        field: 'administrators',
        label: 'Administratori',
        severity: 'high',
        added,
        removed,
      })
    }
  }

  return changes
}

// Romanian one-liner per change, shared by the email and the API response so
// the two can never drift apart.
function describeChange(change) {
  if (change.field === 'administrators') {
    const bits = []
    if (change.added.length) {
      bits.push('intrat: ' + change.added.map(a => `${a.name}${a.role ? ` (${a.role})` : ''}`).join(', '))
    }
    if (change.removed.length) {
      bits.push('ieșit: ' + change.removed.map(a => `${a.name}${a.role ? ` (${a.role})` : ''}`).join(', '))
    }
    return bits.join(' · ')
  }
  return change.before ? `${change.before} → ${change.after}` : `${change.after}`
}

// ── Storage ──────────────────────────────────────────────────────────────

async function listWatches(db, userId) {
  await ensureIndexes(db)
  return db.collection('watchlists')
    .find({ userId }, { projection: { _id: 0, userId: 0 } })
    .sort({ createdAt: -1 })
    .toArray()
}

async function addWatch(db, userId, { cui, name }) {
  await ensureIndexes(db)
  const col = db.collection('watchlists')
  const count = await col.countDocuments({ userId })
  if (count >= MAX_WATCHES_PRO) {
    const err = new Error(`Poți monitoriza cel mult ${MAX_WATCHES_PRO} firme.`)
    err.code = 'WATCH_LIMIT'
    throw err
  }
  const now = new Date()
  const res = await col.updateOne(
    { userId, cui },
    {
      $set: { name: name || null },
      $setOnInsert: {
        id: crypto.randomUUID(),
        userId,
        cui,
        createdAt: now,
        // No snapshot yet on purpose: the first sweep records the baseline and
        // sends nothing, so adding a company never fires a bogus "s-a
        // schimbat" on data that was simply never seen before.
        snapshot: null,
        lastCheckedAt: null,
        lastAlertPeriod: null,
      },
    },
    { upsert: true }
  )
  return { created: !!res.upsertedCount }
}

async function removeWatch(db, userId, cui) {
  await ensureIndexes(db)
  const res = await db.collection('watchlists').deleteOne({ userId, cui })
  return res.deletedCount > 0
}

module.exports = {
  MAX_WATCHES_PRO,
  ensureIndexes,
  buildSnapshot,
  diffSnapshots,
  describeChange,
  listWatches,
  addWatch,
  removeWatch,
}
