// paianjenul-watch: the monthly diff behind the Pro monitoring feature.
//
// Reads every watchlist row, fetches each watched company once from the
// self-hosted registry API, compares it against the snapshot stored the last
// time we looked, and emails each Pro account one digest of what moved.
//
//   scripts/paianjenul-watch                 dry run: prints what would go out
//   scripts/paianjenul-watch --send          actually sends
//   scripts/paianjenul-watch --test you@x.com --send   one test address only
//   scripts/paianjenul-watch --preview > /tmp/watch.html   render, send nothing
//
// Dry run is the default on purpose, same as scripts/paianjenul-mail.js.
//
// Cron: monthly, AFTER the ONRC re-index (day 10) and the financials pass
// (day 12) have landed, so the diff is against fresh data rather than against
// the same dump we already reported.
//
//   30 6 13 * * cd /path/to/web && node scripts/paianjenul-watch.js --send >> /var/log/paianjenul-watch.log 2>&1
//
// The upstream is called DIRECTLY, not through our own /api/anaf proxy: that
// proxy rate limits 30 requests a minute per IP and a sweep would throttle
// itself against its own server.
const { MongoClient } = require('mongodb')
const watchlist = require('../lib/server/watchlist')
const mail = require('../lib/server/mail')

const FETCH_DELAY_MS = 120 // the registry API is ours, but stay polite

function arg(flag) {
  const i = process.argv.indexOf(flag)
  return i === -1 ? null : String(process.argv[i + 1] || '')
}

function has(flag) {
  return process.argv.includes(flag)
}

function requireEnv(name) {
  const v = process.env[name]
  if (!v) {
    console.error(`Missing required env var: ${name} (load the settings file first: set -a; . ./.env.local; set +a)`)
    process.exit(1)
  }
  return v
}

// The period stamp that makes a re-run inside the same month a no-op.
function currentPeriod() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Bucharest', year: 'numeric', month: '2-digit',
  }).formatToParts(new Date())
  const year = parts.find(p => p.type === 'year').value
  const month = parts.find(p => p.type === 'month').value
  return `${year}-${month}`
}

function mask(addr) {
  const [user, domain] = String(addr).split('@')
  return user.slice(0, 2) + '***@' + domain
}

async function fetchCompany(cui) {
  const base = requireEnv('ANAF_UPSTREAM_BASE').replace(/\/+$/, '')
  const headers = { Accept: 'application/json' }
  if (process.env.ANAF_UPSTREAM_KEY) headers['X-Api-Key'] = process.env.ANAF_UPSTREAM_KEY
  const res = await fetch(`${base}/company/${cui}`, { headers })
  if (!res.ok) throw new Error(`upstream ${res.status} for CUI ${cui}`)
  const json = await res.json()
  if (!json.success || !json.data) throw new Error(`upstream had no data for CUI ${cui}`)
  return json.data
}

async function main() {
  const send = has('--send')
  const preview = has('--preview')
  const testTo = arg('--test')
  const period = currentPeriod()

  const client = new MongoClient(requireEnv('MONGO_URL'))
  await client.connect()
  const db = client.db(process.env.DB_NAME || 'paianjenul')

  try {
    const rows = await db.collection('watchlists').find({}).toArray()
    if (!rows.length) {
      console.log('No watchlist rows. Nothing to do.')
      return
    }

    const users = await db.collection('users')
      .find({ id: { $in: [...new Set(rows.map(r => r.userId))] } })
      .toArray()
    const userById = new Map(users.map(u => [u.id, u]))

    // One fetch per distinct company, however many accounts watch it.
    const cuis = [...new Set(rows.map(r => r.cui))]
    console.log(`${rows.length} watch rows · ${cuis.length} distinct companies · period ${period}`)

    const snapshots = new Map()
    const failed = []
    for (const cui of cuis) {
      try {
        snapshots.set(cui, watchlist.buildSnapshot(await fetchCompany(cui)))
      } catch (e) {
        // A company that cannot be fetched is skipped, never reported as
        // changed: an upstream gap must not look like a company event.
        failed.push(`${cui}: ${e.message}`)
      }
      await new Promise(r => setTimeout(r, FETCH_DELAY_MS))
    }
    if (failed.length) console.warn(`Could not fetch ${failed.length} companies:\n  ` + failed.join('\n  '))

    const buckets = new Map()   // userId -> [{ rowId, cui, name, changes, snapshot }]
    const baselines = []        // rows seen for the first time
    const quiet = []            // rows checked, nothing moved

    for (const row of rows) {
      const next = snapshots.get(row.cui)
      if (!next) continue

      if (!row.snapshot) {
        baselines.push(row)
        continue
      }
      const changes = watchlist.diffSnapshots(row.snapshot, next)
      if (!changes.length) {
        quiet.push(row)
        continue
      }
      if (!buckets.has(row.userId)) buckets.set(row.userId, [])
      buckets.get(row.userId).push({
        rowId: row.id,
        cui: row.cui,
        name: next.name || row.name,
        changes,
        snapshot: next,
      })
    }

    // A dry run must not touch a single row. Advancing a snapshot outside a
    // real send would move the baseline past a change nobody was told about,
    // and the next sweep would find nothing left to report.
    const update = async (id, set) => {
      if (!send) return
      await db.collection('watchlists').updateOne({ id }, { $set: set })
    }

    // First sight records the baseline and says nothing, so adding a company
    // never fires a bogus "s-a schimbat" on data we had simply never seen.
    for (const row of baselines) {
      const snap = snapshots.get(row.cui)
      await update(row.id, { snapshot: snap, name: row.name || snap.name, lastCheckedAt: new Date() })
    }
    for (const row of quiet) {
      await update(row.id, { snapshot: snapshots.get(row.cui), lastCheckedAt: new Date() })
    }
    console.log(`Baselines recorded: ${baselines.length} · unchanged: ${quiet.length} · with changes: ${[...buckets.values()].reduce((n, v) => n + v.length, 0)}`)

    let sentCount = 0
    let failedCount = 0
    for (const [userId, items] of buckets) {
      const user = userById.get(userId)
      const label = user ? mask(user.email) : `user ${userId}`

      // Snapshots move forward even when no email goes out, so a free account
      // that later subscribes starts from today rather than being handed a
      // year of accumulated diffs in its first alert.
      const advance = async () => {
        for (const item of items) {
          await update(item.rowId, {
            snapshot: item.snapshot, name: item.name, lastCheckedAt: new Date(), lastAlertPeriod: period,
          })
        }
      }

      if (!user || !user.email) {
        console.log(`  skip ${label}: no account row`)
        await advance()
        continue
      }
      if (!user.entitled) {
        console.log(`  skip ${label}: not Pro (${items.length} changed)`)
        await advance()
        continue
      }
      // Idempotence stamp: a second run inside the same month cannot
      // double-send, the same way paianjenul-mail.js stamps per campaign.
      const already = items.every(item => {
        const row = rows.find(r => r.id === item.rowId)
        return row && row.lastAlertPeriod === period
      })
      if (already && !testTo) {
        console.log(`  skip ${label}: already alerted for ${period}`)
        continue
      }

      const message = mail.buildWatchAlertEmail({
        items,
        period,
        describeChange: watchlist.describeChange,
      })

      if (preview) {
        process.stdout.write(message.html)
        continue
      }
      if (!send) {
        console.log(`  WOULD SEND to ${label}: ${message.subject}`)
        for (const item of items) {
          for (const ch of item.changes) {
            console.log(`      ${item.name || item.cui} · ${ch.label}: ${watchlist.describeChange(ch)}`)
          }
        }
        continue
      }

      const to = testTo || user.email
      const ok = await mail.sendEmail(to, message)
      if (ok) {
        sentCount += 1
        console.log(`  sent to ${mask(to)}: ${message.subject}`)
        if (!testTo) await advance()
      } else {
        // Snapshots stay put so the next run retries instead of silently
        // swallowing the change.
        failedCount += 1
        console.error(`  SEND FAILED for ${label}, snapshots left untouched for retry`)
      }
    }

    if (!send && !preview) console.log('\nDry run. Nothing was sent. Add --send to send for real.')
    else if (send) console.log(`\nDone. ${sentCount} email(s) sent, ${failedCount} failed.`)
    // The wrapper pages the phone on a non-zero exit, and a refused send or a
    // registry that answered for no company would otherwise end the run with 0.
    if (failedCount || (cuis.length && failed.length === cuis.length)) process.exitCode = 1
  } finally {
    await client.close()
  }
}

main().catch(err => {
  console.error('paianjenul-watch failed:', err)
  process.exit(1)
})
