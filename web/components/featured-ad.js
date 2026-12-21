'use client'

import { useEffect, useState } from 'react'
import { ADS } from '@/lib/ads'
import PromoCard from '@/components/promo-card'

// Renders one ad, chosen at random per page load, as a featured card.
// Index starts at 0 so the server render and the first client render match
// (no hydration mismatch, and no flicker when there is a single ad); it
// randomises after mount only when there is more than one ad to rotate.
export default function FeaturedAd() {
  const [index, setIndex] = useState(0)

  useEffect(() => {
    if (ADS.length > 1) {
      setIndex(Math.floor(Math.random() * ADS.length))
    }
  }, [])

  const ad = ADS[index]
  if (!ad) return null

  return <PromoCard {...ad} />
}
