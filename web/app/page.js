import './landing.css'
import LandingPage from '@/components/landing/landing-page'

// Landing (task 747, design "C Detective"). Metadata, JSON-LD, analytics and
// the cookie consent come from app/layout.js; the page itself is the client
// component, which carries its own pre-paint theme script.
export const metadata = {
  alternates: { canonical: '/' },
}

export default function Home() {
  return <LandingPage />
}
