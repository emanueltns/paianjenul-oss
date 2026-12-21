import '../landing.css'
import '@/components/investigate/investigate.css'
import '@/components/site/site.css'

export const metadata = {
  title: 'Investighează o firmă | paianjenul.ro',
  robots: {
    index: false,
    follow: false,
  },
  alternates: { canonical: '/investigate' },
}

export default function InvestigateLayout({ children }) {
  return children
}
