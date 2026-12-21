'use client'

import { useEffect, useState } from 'react'
import { FileDown, Loader2 } from 'lucide-react'
import { openAccountDialog } from '@/components/account'
import { useFeatureFlags } from '@/lib/feature-flags'
import { anafFetch, isPublicCui, useProStatus } from '@/lib/investigate-client'

const fileName = (disposition, cui) => /filename="([^"]+)"/.exec(disposition || '')?.[1] || `raport-paianjenul-${cui}.pdf`

// The Pro verification report (PDF, every section with its source), for the
// card's icon row next to WatchButton. Free and anonymous visitors see the
// PRO badge and get the upgrade dialog. The download goes through anafFetch,
// not a plain link: a comp key travels in a header, which a link cannot send.
export default function ReportButton({ cui }) {
  const isPro = useProStatus()
  const flags = useFeatureFlags()
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState('')

  useEffect(() => { setNote('') }, [cui])

  // Only an explicit false switches it off, the server gate's own rule.
  if (!isPublicCui(cui) || flags['pdf-report'] === false) return null

  const download = async () => {
    if (!isPro) { openAccountDialog('upgrade'); return }
    setBusy(true)
    setNote('')
    try {
      const res = await anafFetch(`/api/report/${cui}`)
      if (res.status === 402) { openAccountDialog('upgrade'); return }
      if (!res.ok || !(res.headers.get('content-type') || '').includes('application/pdf')) {
        const json = await res.json().catch(() => ({}))
        setNote(json.disabled ? 'Raportul PDF este oprit momentan.' : json.error || 'Raportul nu a putut fi generat. Încearcă din nou.')
        return
      }
      const url = URL.createObjectURL(await res.blob())
      const a = document.createElement('a')
      a.href = url
      a.download = fileName(res.headers.get('content-disposition'), cui)
      document.body.appendChild(a)
      a.click()
      a.remove()
      // Revoking in the same tick cancels the download in some browsers.
      setTimeout(() => URL.revokeObjectURL(url), 30_000)
    } catch {
      setNote('Eroare de rețea. Încearcă din nou.')
    } finally {
      setBusy(false)
    }
  }

  const label = `Raport de verificare PDF, cu surse${isPro ? '' : ' (Pro)'}`
  return (
    <div className="relative">
      <button type="button" onClick={download} disabled={busy} title={label} aria-label={label} aria-busy={busy}
        className="inv-icon-btn">
        {busy ? <Loader2 size={16} className="animate-spin" /> : <FileDown size={16} />}
        {!isPro && <span className="pro" aria-hidden="true">PRO</span>}
      </button>
      {note && <p className="inv-icon-note" role="status">{note}</p>}
    </div>
  )
}
