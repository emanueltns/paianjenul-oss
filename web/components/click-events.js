'use client'

import { useEffect } from 'react'

// Sends a Umami event for every click on a link marked data-track="<name>",
// with each data-track-<key> attribute as a property. Umami's own
// data-umami-event handler holds a same-tab link until its request answers,
// so a slow analytics server would freeze the network button. This one lets
// the click go on; Umami sends with keepalive, which outlives the page.
// Nothing is sent before the visitor accepts analytics: window.umami is
// loaded only then (components/cookie-consent.js). A middle click opens a new
// tab without a click event, so auxclick counts it.
export default function ClickEvents() {
  useEffect(() => {
    const onClick = e => {
      if (e.type === 'auxclick' && e.button !== 1) return
      const a = e.target.closest?.('a[data-track]')
      if (!a || !window.umami?.track) return
      const data = {}
      for (const { name, value } of a.attributes) {
        if (name.startsWith('data-track-')) data[name.slice('data-track-'.length)] = value
      }
      window.umami.track(a.dataset.track, data)
    }
    document.addEventListener('click', onClick, true)
    document.addEventListener('auxclick', onClick, true)
    return () => {
      document.removeEventListener('click', onClick, true)
      document.removeEventListener('auxclick', onClick, true)
    }
  }, [])
  return null
}
