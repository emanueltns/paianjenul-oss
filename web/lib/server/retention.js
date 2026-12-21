// Retention limits as MongoDB TTL indexes, so the periods of the GDPR
// retention schedule are enforced by the database rather than by a cleanup
// job someone has to remember (report items B6 and B10).
//
// A TTL index only deletes rows whose field holds a Date; a row without the
// field is kept.
const DAY_S = 86400

const TTL_INDEXES = [
  { collection: 'search_events', field: 'ts', days: 90 },
  { collection: 'visitors', field: 'lastSeen', days: 396 },     // 13 months after the last visit
  { collection: 'feedback', field: 'createdAt', days: 730 },
  { collection: 'leads', field: 'createdAt', days: 730 },
  { collection: 'ad_requests', field: 'createdAt', days: 730 },
  { collection: 'deletion_log', field: 'at', days: 1096 },
]

// IndexOptionsConflict and IndexKeySpecsConflict: an index on the same key
// already exists with other options (a plain index, or an older period).
const CONFLICT_CODES = [85, 86]

// createIndex with identical options is a no-op, so this runs safely on every
// start. A conflicting index is changed in place with collMod rather than
// dropped, so the collection is never left without it.
async function ensureTtlIndex(db, { collection, field, days }) {
  const expireAfterSeconds = days * DAY_S
  try {
    await db.collection(collection).createIndex({ [field]: 1 }, { expireAfterSeconds })
    return 'created'
  } catch (err) {
    if (!CONFLICT_CODES.includes(err.code)) throw err
    await db.command({ collMod: collection, index: { keyPattern: { [field]: 1 }, expireAfterSeconds } })
    return 'modified'
  }
}

// Once per process. A failure is logged and does not block the request that
// happened to open the connection; the next process start tries again.
let ensured = null
function ensureRetentionIndexes(db) {
  if (!ensured) {
    ensured = Promise.all(TTL_INDEXES.map(spec => ensureTtlIndex(db, spec).catch(err => {
      console.error(`TTL index ${spec.collection}.${spec.field} not set:`, err.message)
      return 'failed'
    })))
  }
  return ensured
}

module.exports = { TTL_INDEXES, ensureTtlIndex, ensureRetentionIndexes }
