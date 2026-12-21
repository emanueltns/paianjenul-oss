// Where the Pro satellite view pins a company: its registered office at
// street level when the address resolves, otherwise the registry's town
// centre with the registry's own precision. lib/server/geocode.js holds the
// address choice, the Nominatim rate limit and the cache.
import { requirePro } from '@/lib/server/pro-gate'
import { connectToMongo } from '@/lib/server/mongo'
import { companyApi } from '@/lib/server/upstream'
import { locateOffice, townCentre } from '@/lib/server/geocode'

export const dynamic = 'force-dynamic'
// A GET-only handler in Next 14.2 keeps every fetch in the data cache for good:
// the feature switch read by requirePro, the registry address and Nominatim.
// The Mongo cache is the only one this route may have.
export const fetchCache = 'force-no-store'

// Paid content: never kept by the edge or a shared cache.
const answer = (body, status = 200) => Response.json(body, { status, headers: { 'Cache-Control': 'private, no-store' } })

export async function GET(request, { params }) {
  const refused = await requirePro(request, { flag: 'office-satellite', message: 'Vederea din satelit a sediului este inclusă în Pro.' })
  if (refused) return refused

  if (!/^\d{1,10}$/.test(params.cui) || !Number(params.cui)) return answer({ success: false, error: 'CUI invalid' }, 400)
  const cui = Number(params.cui)

  let company
  try {
    company = await companyApi(`company/${cui}`)
  } catch (err) {
    console.error(`geocode ${cui}: company lookup failed:`, err.message)
    return answer({ success: false, error: 'Registrul nu răspunde acum. Încearcă din nou în câteva minute.' }, 502)
  }
  if (!company) return answer({ success: false, error: 'Firma nu a fost găsită' }, 404)

  // Without the cache there is no geocoding at all, so a database outage
  // shows the town centre instead of sending Nominatim a request per view.
  let place
  try {
    place = await locateOffice({ cui, company, db: await connectToMongo() })
  } catch (err) {
    console.error(`geocode ${cui}:`, err.message)
    place = townCentre(company)
  }
  return answer({ success: true, data: { cui, address: company.address || null, ...place } })
}
