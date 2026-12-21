// One pooled MongoClient per serverless instance, shared by every route
// (the API catch-all and /mcp).
const { MongoClient } = require('mongodb')
const { ensureRetentionIndexes } = require('./retention')

// Global MongoDB client promise for connection reuse in serverless
// Using a promise prevents race conditions where multiple requests
// each create their own connection before the first one resolves
let clientPromise = null

function getClientPromise() {
  if (clientPromise) return clientPromise

  if (!process.env.MONGO_URL) {
    throw new Error('MONGO_URL environment variable is not set')
  }

  const client = new MongoClient(process.env.MONGO_URL, {
    maxPoolSize: 3,
    minPoolSize: 0,
    maxIdleTimeMS: 30000,
    serverSelectionTimeoutMS: 10000,
  })

  // A rejected connect must not stay cached: on the long-lived VPS server it
  // failed every database route for 16 hours until a restart (2026-10-09).
  clientPromise = client.connect().catch((err) => {
    clientPromise = null
    client.close().catch(() => {})
    throw err
  })
  return clientPromise
}

async function connectToMongo() {
  const client = await getClientPromise()
  const db = client.db(process.env.DB_NAME || 'paianjenul')
  // The first connection of a process sets the retention TTLs in the
  // background; every later call gets the same settled promise back.
  ensureRetentionIndexes(db)
  return db
}

module.exports = { connectToMongo }
