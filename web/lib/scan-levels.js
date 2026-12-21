// How far the network board may reach. A firm's level is the number of
// people between it and the firm or person the visitor opened: a seed and
// its people are level 0, the other firms of a level-L person are L + 1.
//
// Free maps 2 levels ("Harta conexiunilor, 2 niveluri"). Pro with the
// deep-scan-unlimited switch expands until nothing new turns up and pauses
// every SCAN_PAUSE_EVERY new firms, so a large web cannot freeze the tab (a
// 525-firm scan crashed one). Pro with the switch off keeps the scan it had
// before: 2 levels per run, counted from the people already on the board,
// and manual expansion without a limit.
const FREE_SCAN_LEVELS = 2
const SCAN_PAUSE_EVERY = 250

function scanPolicy({ isPro, unlimited }) {
  if (!isPro) return { free: true, fromSeed: true, maxLevel: FREE_SCAN_LEVELS, pauseEvery: 0 }
  if (unlimited) return { free: false, fromSeed: true, maxLevel: Infinity, pauseEvery: SCAN_PAUSE_EVERY }
  return { free: false, fromSeed: false, maxLevel: 2, pauseEvery: 0 }
}

const levelOf = (node) => (Number.isFinite(node?.data?.level) ? node.data.level : 0)

const canExpand = (policy, personLevel) => !policy.fromSeed || personLevel < policy.maxLevel

const withinReach = (policy, level) => !policy.fromSeed || level <= policy.maxLevel

// A firm sits one level past the closest of its people already on the board,
// or past the person it was reached from (`hint` is that person's level + 1:
// ANAF links some people to a firm that does not list them). Neither: a seed.
function firmLevel(hint, adminLevels) {
  const level = Math.min(hint ?? Infinity, ...adminLevels.map(l => l + 1))
  return Number.isFinite(level) ? level : 0
}

const nextPauseAt = (found, every) => (Math.floor(found / every) + 1) * every

// Boards saved or exported before levels existed. Levels that are present
// stay; every connected group without one is measured from its first firm,
// so a board the old unlimited scan built cannot restart at level 0.
function backfillLevels(nodes, edges) {
  if (nodes.every(n => Number.isFinite(n.data?.level))) return nodes
  const type = new Map(nodes.map(n => [n.id, n.type]))
  const adj = new Map()
  for (const e of edges || []) {
    if (!type.has(e.source) || !type.has(e.target)) continue
    for (const [a, b] of [[e.source, e.target], [e.target, e.source]]) {
      if (!adj.has(a)) adj.set(a, [])
      adj.get(a).push(b)
    }
  }
  const dist = new Map()
  const relax = (start) => {
    const queue = [...start]
    while (queue.length) {
      const id = queue.shift()
      for (const next of adj.get(id) || []) {
        const d = dist.get(id) + (type.get(next) === 'company' ? 1 : 0)
        if (dist.has(next) && dist.get(next) <= d) continue
        dist.set(next, d)
        queue.push(next)
      }
    }
  }
  const known = nodes.filter(n => Number.isFinite(n.data?.level))
  for (const n of known) dist.set(n.id, n.data.level)
  relax(known.map(n => n.id))
  for (const kind of ['company', 'person']) {
    for (const n of nodes) {
      if (n.type !== kind || dist.has(n.id)) continue
      dist.set(n.id, 0)
      relax([n.id])
    }
  }
  return nodes.map(n => (Number.isFinite(n.data?.level) ? n : { ...n, data: { ...n.data, level: dist.get(n.id) ?? 0 } }))
}

module.exports = { FREE_SCAN_LEVELS, SCAN_PAUSE_EVERY, scanPolicy, levelOf, canExpand, withinReach, firmLevel, nextPauseAt, backfillLevels }
