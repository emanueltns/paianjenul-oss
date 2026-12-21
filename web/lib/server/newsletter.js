// Newsletter subscribers. A row exists only with a consent record (see
// lib/newsletter-consent.js); /unsubscribe deletes it.

// 'subscribed' for a new address, 'already' for one on the list. An address
// that joined before consent was recorded gets the record now, since it has
// just given it.
async function subscribe(db, email, consent) {
  const col = db.collection('subscribers')
  await col.createIndex({ email: 1 }, { unique: true }).catch(() => {})
  try {
    await col.insertOne({ email, subscribedAt: consent.at, source: consent.source, consent })
    return 'subscribed'
  } catch (e) {
    if (e.code !== 11000) throw e
    await col.updateOne({ email, consent: { $exists: false } }, { $set: { consent } })
    return 'already'
  }
}

module.exports = { subscribe }
