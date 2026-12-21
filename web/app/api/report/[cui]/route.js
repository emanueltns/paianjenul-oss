import proGate from '@/lib/server/pro-gate'
import lookup from '@/lib/server/lookup'
import report from '@/lib/server/report-pdf'

// GET /api/report/{cui}: the Pro verification report as a PDF download.
export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'
// A route with only GET keeps every fetch in Next's data cache, the flag read
// in the Pro gate included: without this, switching pdf-report off would be
// ignored and the report would print stale data under a fresh time.
export const fetchCache = 'force-no-store'

const refusal = (error, status) => Response.json({ success: false, error }, { status, headers: { 'Cache-Control': 'no-store' } })

export async function GET(request, { params }) {
  const refused = await proGate.requirePro(request, {
    flag: 'pdf-report',
    message: 'Raportul de verificare PDF, cu tot cu surse, este inclus în Pro.',
  })
  if (refused) return refused
  const cui = lookup.parseCui(params.cui)
  if (!cui) return refusal('CUI invalid: 2 până la 10 cifre, cu sau fără RO.', 400)
  try {
    const data = await report.gather(cui)
    if (data.company.ok && !data.company.data) return refusal(`Nu există o firmă cu CUI ${cui} în registrul comerțului.`, 404)
    const pdf = await report.render(report.model(data))
    return new Response(pdf, {
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Disposition': `attachment; filename="${report.filename(cui, data.generatedAt)}"`,
        'Content-Length': String(pdf.length),
        'Cache-Control': 'private, no-store',
      },
    })
  } catch (err) {
    console.error(`report ${cui} failed:`, err)
    return refusal('Raportul nu a putut fi generat acum. Încearcă din nou în câteva minute.', 500)
  }
}
