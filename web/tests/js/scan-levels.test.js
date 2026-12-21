// node --test tests/js/*.test.js
const test = require('node:test')
const assert = require('node:assert')
const {
  FREE_SCAN_LEVELS, SCAN_PAUSE_EVERY, scanPolicy, levelOf, canExpand, withinReach, firmLevel, nextPauseAt, backfillLevels,
} = require('../../lib/scan-levels')

const co = (id, level) => ({ id: `company-${id}`, type: 'company', data: level === undefined ? {} : { level } })
const pe = (id, level) => ({ id: `person-${id}`, type: 'person', data: level === undefined ? {} : { level } })
const link = (p, c) => ({ id: `person-${p}->company-${c}`, source: `person-${p}`, target: `company-${c}` })
const levels = nodes => Object.fromEntries(nodes.map(n => [n.id, n.data.level]))

test('free maps two levels from the seed and never pauses', () => {
  const free = scanPolicy({ isPro: false, unlimited: true })
  assert.deepStrictEqual(free, { free: true, fromSeed: true, maxLevel: FREE_SCAN_LEVELS, pauseEvery: 0 })
  assert.strictEqual(FREE_SCAN_LEVELS, 2)
  assert.ok(canExpand(free, 0))
  assert.ok(canExpand(free, 1))
  assert.ok(!canExpand(free, 2))
  assert.ok(withinReach(free, 2))
  assert.ok(!withinReach(free, 3))
})

test('pro with the switch on has no level limit and pauses every 250 new firms', () => {
  const pro = scanPolicy({ isPro: true, unlimited: true })
  assert.strictEqual(pro.maxLevel, Infinity)
  assert.strictEqual(pro.pauseEvery, SCAN_PAUSE_EVERY)
  assert.strictEqual(SCAN_PAUSE_EVERY, 250)
  assert.ok(canExpand(pro, 40))
  assert.ok(withinReach(pro, 40))
})

test('pro with the switch off keeps the old scan: 2 levels per run, from the board, no limit by hand', () => {
  const pro = scanPolicy({ isPro: true, unlimited: false })
  assert.deepStrictEqual(pro, { free: false, fromSeed: false, maxLevel: 2, pauseEvery: 0 })
  assert.ok(canExpand(pro, 7))
  assert.ok(withinReach(pro, 9))
})

test('only an explicit true turns the unlimited scan on', () => {
  assert.strictEqual(scanPolicy({ isPro: true, unlimited: undefined }).fromSeed, false)
})

test('a firm sits one level past its closest person on the board, or past the person it came from', () => {
  assert.strictEqual(firmLevel(undefined, []), 0)
  assert.strictEqual(firmLevel(undefined, [2]), 3)
  assert.strictEqual(firmLevel(undefined, [2, 0]), 1)
  assert.strictEqual(firmLevel(2, []), 2)
  assert.strictEqual(firmLevel(3, [0]), 1)
  assert.strictEqual(firmLevel(1, [4]), 1)
})

test('the pause comes at each multiple of 250, however far a step overshot', () => {
  assert.strictEqual(nextPauseAt(0, 250), 250)
  assert.strictEqual(nextPauseAt(253, 250), 500)
  assert.strictEqual(nextPauseAt(500, 250), 750)
  assert.strictEqual(nextPauseAt(749, 250), 750)
})

test('a missing level reads as 0 only where nothing else is known', () => {
  assert.strictEqual(levelOf({ data: { level: 2 } }), 2)
  assert.strictEqual(levelOf({ data: {} }), 0)
})

test('a board with levels comes back untouched', () => {
  const nodes = [co('a', 0), pe('p', 0)]
  assert.strictEqual(backfillLevels(nodes, [link('p', 'a')]), nodes)
})

test('an old board is measured from its first firm, people at the level of their closest firm', () => {
  // a - p - b - q - c - r - d: the old unlimited scan built 3 levels past a.
  const nodes = [co('a'), pe('p'), co('b'), pe('q'), co('c'), pe('r'), co('d')]
  const edges = [link('p', 'a'), link('p', 'b'), link('q', 'b'), link('q', 'c'), link('r', 'c'), link('r', 'd')]
  assert.deepStrictEqual(levels(backfillLevels(nodes, edges)), {
    'company-a': 0, 'person-p': 0, 'company-b': 1, 'person-q': 1, 'company-c': 2, 'person-r': 2, 'company-d': 3,
  })
})

test('every separate investigation on the board starts from its own first firm', () => {
  const nodes = [co('a'), pe('p'), co('b'), co('x'), pe('y'), co('z')]
  const edges = [link('p', 'a'), link('p', 'b'), link('y', 'x'), link('y', 'z')]
  const out = levels(backfillLevels(nodes, edges))
  assert.strictEqual(out['company-a'], 0)
  assert.strictEqual(out['company-b'], 1)
  assert.strictEqual(out['company-x'], 0)
  assert.strictEqual(out['company-z'], 1)
})

test('known levels stay and the unknown ones are measured from them', () => {
  const nodes = [co('a', 0), pe('p', 0), co('b', 1), pe('q'), co('c')]
  const edges = [link('p', 'a'), link('p', 'b'), link('q', 'b'), link('q', 'c')]
  const out = levels(backfillLevels(nodes, edges))
  assert.strictEqual(out['company-b'], 1)
  assert.strictEqual(out['person-q'], 1)
  assert.strictEqual(out['company-c'], 2)
})

test('a person with no firm left and edges to missing nodes do not break the backfill', () => {
  const nodes = [pe('lonely'), co('a')]
  const out = levels(backfillLevels(nodes, [link('ghost', 'a')]))
  assert.deepStrictEqual(out, { 'person-lonely': 0, 'company-a': 0 })
})
