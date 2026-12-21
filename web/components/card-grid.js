'use client'

import { Children, useEffect, useLayoutEffect, useRef } from 'react'
import './card-grid.css'

// Cards in two columns where each card goes under the column that ends
// higher, in source order, so a long card on one side leaves no hole beside
// the next ones (styles in card-grid.css). One column on a phone, same order.
//
// The grid has rows of ROW px and no row gap; each card spans its own height
// plus GAP, and the browser's auto-placement then puts it in the first free
// column from the top. Heights are measured by a ResizeObserver, so a card
// that loads, opens a list or disappears re-places the cards after it. The
// spans are set inside the observer callback, before the frame is painted: a
// card's own height does not depend on its span, so this starts no new
// notification, and a grown card never overlaps the one below for a frame.
// The span is handed over as --card-rows and only a screen at two-column
// width applies it: a print lays the page out again at another width, where
// spans measured on the screen would leave a page of blank under each card.
// Firefox caps a grid at 10,000 lines: past MAX_ROWS the grid stays a plain
// one (cards side by side in rows) rather than overlapping.
const ROW = 4
const GAP = 18
const MAX_ROWS = 9000

const useIsoLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect

export default function CardGrid({ className = '', children, ...rest }) {
  const ref = useRef(null)

  useIsoLayoutEffect(() => {
    const grid = ref.current
    if (!grid || typeof ResizeObserver === 'undefined') return
    const place = () => {
      const items = [...grid.children]
      const columns = getComputedStyle(grid).gridTemplateColumns.split(' ').length
      const spans = items.map(el => {
        const h = el.getBoundingClientRect().height
        return h > 0 ? Math.ceil((h + GAP) / ROW) : 0
      })
      const on = columns > 1 && spans.reduce((a, b) => a + b, 0) <= MAX_ROWS
      items.forEach((el, i) => {
        const rows = on && spans[i] ? String(spans[i]) : ''
        if (el.style.getPropertyValue('--card-rows') !== rows) el.style.setProperty('--card-rows', rows)
      })
      if (on) grid.dataset.ready = ''
      else delete grid.dataset.ready
    }
    const sizes = new ResizeObserver(place)
    const watch = () => {
      sizes.disconnect()
      for (const el of grid.children) sizes.observe(el)
    }
    const added = new MutationObserver(watch)
    added.observe(grid, { childList: true })
    watch()
    place()
    return () => {
      sizes.disconnect()
      added.disconnect()
    }
  }, [])

  return (
    <div ref={ref} className={`card-grid ${className}`.trim()} {...rest}>
      {Children.toArray(children).map(child => (
        <div key={child.key} className="card-grid-item">{child}</div>
      ))}
    </div>
  )
}
