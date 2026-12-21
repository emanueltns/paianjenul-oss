'use client'

import SitePage from '@/components/site/site-page'
import { PageHead } from '@/components/doc-page'
import { AccountDialog } from '@/components/account'
import BulkSanctions from '@/components/investigate/bulk-sanctions'
import { useProStatus } from '@/lib/investigate-client'
import '@/components/investigate/investigate.css'

// The Pro bulk screening on a page of its own, so a compliance check of a
// supplier list does not start from the network canvas.
export default function SanctiuniPage() {
  const isPro = useProStatus()
  return (
    <SitePage tag="SANCȚIUNI">
      <PageHead kicker="Pro" title="Verificare sancțiuni în masă">
        Lipește CUI-urile furnizorilor sau ale clienților tăi. Verificăm fiecare firmă și pe administratorii ei
        în listele consolidate de sancțiuni ale UE, ONU și SUA (OFAC).
      </PageHead>
      <div className="mt-8">
        <BulkSanctions isPro={isPro} />
      </div>
      <AccountDialog />
    </SitePage>
  )
}
