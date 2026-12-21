// Public requests board (/cereri), task 720.
//
// The `feedback` collection holds what visitors typed, which can include an
// email, a phone number or a name. Nothing from it reaches the public API
// except the fields the triage pass wrote (publicTitle, publicSummary), and
// only for docs that pass marked public. Keep PUBLIC_FIELDS the single place
// that decides what leaves the database.
const crypto = require('crypto')
const { ObjectId } = require('mongodb')

const STATUSES = ['open', 'in_progress', 'done']

const PUBLIC_FIELDS = {
  _id: 1, type: 1, publicTitle: 1, publicSummary: 1, publicStatus: 1,
  likes: 1, publishedAt: 1, startedAt: 1, doneAt: 1,
}

function hashIp(ip) {
  return crypto.createHash('sha256').update(`paianjen-like:${ip}`).digest('hex').slice(0, 32)
}

function toPublic(doc, likedIds) {
  return {
    id: String(doc._id),
    type: doc.type,
    title: doc.publicTitle,
    summary: doc.publicSummary || null,
    status: doc.publicStatus,
    likes: doc.likes || 0,
    liked: likedIds.has(String(doc._id)),
    publishedAt: doc.publishedAt || null,
    startedAt: doc.startedAt || null,
    doneAt: doc.doneAt || null,
  }
}

async function listPublic(db, vid) {
  const docs = await db.collection('feedback')
    .find({ public: true, publicStatus: { $in: STATUSES }, duplicateOf: null })
    .project(PUBLIC_FIELDS)
    .sort({ likes: -1, publishedAt: -1 })
    .limit(300)
    .toArray()
  let liked = new Set()
  if (vid && docs.length) {
    const rows = await db.collection('feedback_likes')
      .find({ vid, feedbackId: { $in: docs.map(d => d._id) } })
      .project({ feedbackId: 1 })
      .toArray()
    liked = new Set(rows.map(r => String(r.feedbackId)))
  }
  return docs.map(d => toPublic(d, liked))
}

// Toggle: a second press takes the like back. The unique index on
// {feedbackId, vid} is what refuses a double like under a race; the
// denormalised `likes` counter only moves when the insert or delete did.
async function toggleLike(db, id, vid, ip) {
  if (!ObjectId.isValid(id)) return { error: 'not_found' }
  const _id = new ObjectId(id)
  const feedback = db.collection('feedback')
  const doc = await feedback.findOne(
    { _id, public: true, publicStatus: { $in: STATUSES } },
    { projection: { _id: 1 } }
  )
  if (!doc) return { error: 'not_found' }

  const likes = db.collection('feedback_likes')
  const removed = await likes.deleteOne({ feedbackId: _id, vid })
  let liked
  if (removed.deletedCount) {
    await feedback.updateOne({ _id }, { $inc: { likes: -1 } })
    liked = false
  } else {
    try {
      await likes.insertOne({ feedbackId: _id, vid, ipHash: hashIp(ip), createdAt: new Date() })
      await feedback.updateOne({ _id }, { $inc: { likes: 1 } })
    } catch (err) {
      if (err.code !== 11000) throw err
    }
    liked = true
  }
  const fresh = await feedback.findOne({ _id }, { projection: { likes: 1 } })
  return { liked, likes: Math.max(0, fresh?.likes || 0) }
}

async function ensureIndexes(db) {
  await db.collection('feedback_likes').createIndex({ feedbackId: 1, vid: 1 }, { unique: true })
  await db.collection('feedback').createIndex({ public: 1, publicStatus: 1 })
}

module.exports = { listPublic, toggleLike, ensureIndexes, PUBLIC_FIELDS, STATUSES }
