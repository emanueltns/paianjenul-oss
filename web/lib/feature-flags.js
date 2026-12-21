'use client'

import { useEffect, useState } from 'react'
import { anafFetch } from '@/lib/investigate-client'

// The data server's feature switches (paianjenul-api/flags.py): each new
// feature ships on, and the owner turns one off without a deploy. Asked
// fresh at most every 30 s, never from the company payload, which carries a
// day-long cache header. Until the answer comes, or when it fails, the
// switched sections stay hidden: their own calls would fail too.
const TTL_MS = 30_000
let seen = { at: 0, promise: null }

function load() {
  if (!seen.promise || Date.now() - seen.at > TTL_MS) {
    seen = {
      at: Date.now(),
      promise: anafFetch('/api/anaf/flags', { cache: 'no-store' })
        .then(r => r.json())
        .then(j => (j?.success && j.data) || {})
        .catch(() => ({})),
    }
  }
  return seen.promise
}

// The answer itself ({} on failure), for code that must wait for it instead
// of acting on the empty default first.
export const whenFlags = load

export function useFeatureFlags() {
  const [flags, setFlags] = useState({})
  useEffect(() => {
    let live = true
    load().then(f => { if (live) setFlags(f) })
    return () => { live = false }
  }, [])
  return flags
}
