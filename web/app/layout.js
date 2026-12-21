import './fonts.css'
import './globals.css'
import CookieConsent from '@/components/cookie-consent'

const SITE = 'https://www.paianjenul.ro'

export const metadata = {
  title: 'paianjenul.ro — Descoperă Pânza Paianjenului Corporatist',
  description: 'Platformă OSINT pentru investigarea rețelelor de firme și administratori din România. Urmărește firele paianjenului - descoperă legături ascunse și posibile scheme de evaziune fiscală.',
  keywords: 'OSINT România, investigație firme, verificare firmă CUI, paianjen corporatist, rețele firme, due diligence, sancțiuni UE ONU OFAC, MCP, Claude, API firme România',
  publisher: 'paianjenul.ro',
  // Hardcoded to the public host. NEXT_PUBLIC_BASE_URL was an Emergent
  // preview URL locally and unset on Vercel production, so og:url shipped
  // as someone else's hostname. No canonical here: an inherited '/' told
  // Google that /cereri and every 404 were the homepage. Each page sets its own.
  metadataBase: new URL(SITE),
  openGraph: {
    title: 'paianjenul.ro — Descoperă Pânza Paianjenului',
    description: 'Platformă OSINT pentru investigarea rețelelor de firme din România',
    url: '/',
    siteName: 'paianjenul.ro',
    locale: 'ro_RO',
    type: 'website',
  },
  twitter: {
    card: 'summary_large_image',
    title: 'paianjenul.ro — Platformă OSINT',
    description: 'Descoperă rețelele ascunse de firme și administratori',
  },
  // No robots default: index, follow is what search engines assume without
  // one, and an explicit one sat next to the noindex Next adds on 404s.
}

const STRUCTURED_DATA = {
  '@context': 'https://schema.org',
  '@graph': [
    {
      '@type': 'Organization', '@id': `${SITE}/#org`, name: 'paianjenul.ro', url: SITE,
    },
    {
      '@type': 'WebApplication', '@id': `${SITE}/#app`, name: 'Paianjenul', url: SITE,
      applicationCategory: 'BusinessApplication', operatingSystem: 'Web',
      inLanguage: 'ro',
      description: 'Verificare firme din România: registrul comerțului (ONRC), bilanțuri ANAF, TVA (VIES), sancțiuni UE, ONU și SUA, conexiuni între firme prin administratori. Disponibil pe web, ca server MCP pentru asistenți AI (https://www.paianjenul.ro/mcp) și prin API.',
      publisher: { '@id': `${SITE}/#org` },
      offers: [
        { '@type': 'Offer', name: 'Gratuit', price: '0', priceCurrency: 'EUR' },
        { '@type': 'Offer', name: 'Pro', price: '15', priceCurrency: 'EUR', description: '15 EUR pe lună primele 3 luni, apoi 29 EUR', url: `${SITE}/pro` },
      ],
    },
  ],
}

export const viewport = {
  width: 'device-width',
  initialScale: 1,
  maximumScale: 5,
}

export default function RootLayout({ children }) {
  return (
    <html lang="ro">
      <head>
        <script dangerouslySetInnerHTML={{__html:'window.addEventListener("error",function(e){if(e.error instanceof DOMException&&e.error.name==="DataCloneError"&&e.message&&e.message.includes("PerformanceServerTiming")){e.stopImmediatePropagation();e.preventDefault()}},true);'}} />
      </head>
      <body className="antialiased">
        {/* Structured data so search engines and AI assistants can tell what
            the service is and where its MCP server and API live. */}
        <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(STRUCTURED_DATA) }} />
        {children}
        <CookieConsent />
      </body>
    </html>
  )
}
