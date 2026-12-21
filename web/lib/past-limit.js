// The API answers 429 once a minute's /api/anaf requests are spent (30 free,
// 120 Pro; app/api/[[...path]]/route.js). Opening one firm spends about five,
// so a visitor reaches it after a handful of firms. A throttled answer read
// as "firm not found" or "no balance sheets" is wrong, so callers wait it
// out: `ask` sends the request, `wait` gets the seconds to wait and resolves
// false to give up and hand the 429 back.
async function pastLimit(ask, wait) {
  while (true) {
    const res = await ask()
    if (res.status !== 429) return res
    if (!(await wait(Number(res.headers.get('Retry-After')) || 60))) return res
  }
}

// A `wait` that sleeps at most `times` times, `step` seconds each (never
// longer than the server asked). The limit is a sliding window, so a short
// step loads as soon as a slot frees instead of after the full minute. The
// default covers 70 s: a window spent in one burst frees at 60 s, and a
// 6th retry landing at 59.9 s would give up one step too early.
// `before(seconds)` runs ahead of each sleep, and again with 0 after it; a
// false from it gives up. The second call stops a load that was replaced
// during the sleep from sending one more request.
function sleepWait({ times = 7, step = 10, before = () => true, sleep = ms => new Promise(r => setTimeout(r, ms)) } = {}) {
  let left = times
  return async (seconds) => {
    const s = Math.min(seconds, step)
    if (left-- <= 0 || before(s) === false) return false
    await sleep(s * 1000)
    return before(0) !== false
  }
}

module.exports = { pastLimit, sleepWait }
