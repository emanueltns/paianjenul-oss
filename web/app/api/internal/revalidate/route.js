import { NextResponse } from 'next/server'
import { revalidatePath } from 'next/cache'
import revalidate from '@/lib/server/revalidate'

export const dynamic = 'force-dynamic'

// POST {"paths": ["/firma/<cui>-<SLUG>", ...]} with X-Revalidate-Secret.
export async function POST(request) {
  const out = revalidate.handle({
    header: request.headers.get('x-revalidate-secret'),
    bodyText: await request.text(),
    revalidate: revalidatePath,
  })
  const res = NextResponse.json(out.body, { status: out.status })
  res.headers.set('Cache-Control', 'no-store')
  return res
}
