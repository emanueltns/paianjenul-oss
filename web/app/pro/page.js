import { PRIVACY_URL, TERMS_URL } from '@/lib/legal-links'
import SitePage from '@/components/site/site-page'
import { AccountDialog } from '@/components/account'
import { PageHead } from '@/components/doc-page'

// The informational plans page that assistant tool messages link to (task
// 730). ChatGPT forbids plugins from linking to a checkout, so this page
// carries no checkout button: subscribing happens on /cont.
export const metadata = {
  title: 'Planuri și acces din asistenți AI | paianjenul.ro',
  description:
    'Ce include planul gratuit și Pro, inclusiv căutarea de firme din Claude, din linia de comandă și prin API: 5 firme pe zi gratuit, 100 cu Pro.',
  alternates: { canonical: '/pro' },
  openGraph: { url: '/pro', title: 'Planuri și acces din asistenți AI | paianjenul.ro' },
}

const MCP_URL = 'https://www.paianjenul.ro/mcp'

const PRO_FRAME = {
  background: 'var(--lp-pro-bg)',
  backdropFilter: 'blur(20px) saturate(150%)',
  WebkitBackdropFilter: 'blur(20px) saturate(150%)',
  border: '1.5px solid var(--lp-accent)',
  boxShadow: '0 0 0 6px var(--lp-accent-soft), 0 30px 60px var(--lp-shadow)',
}

function Dash({ accent }) {
  return <span aria-hidden="true" className={`lp-dash${accent ? ' lp-dash-accent' : ''}`} />
}

// Same cards as the landing's pricing section: glass for the free plan, the
// accent frame for Pro. No buttons, for the reason at the top of the file.
function Plan({ name, price, note, items, pro }) {
  return (
    <div className={`${pro ? '' : 'lp-glass '}flex min-w-0 flex-col gap-[22px] rounded-[14px] p-6 sm:p-7`} style={pro ? PRO_FRAME : undefined}>
      <div className="flex flex-col gap-2">
        <div className="text-[15px] font-semibold" style={{ color: 'var(--lp-heading)' }}>{name}</div>
        <div className="text-[42px] font-bold leading-none tracking-[-0.03em]" style={{ color: 'var(--lp-heading)' }}>{price}</div>
        {note && <div className="text-[13px] leading-[1.5]" style={{ color: 'var(--lp-muted-2)' }}>{note}</div>}
      </div>
      <ul className="m-0 flex list-none flex-col gap-[11px] p-0">
        {items.map(i => (
          <li key={i} className="flex gap-2.5 text-[14.5px] leading-[1.45]" style={{ color: 'var(--lp-text)' }}>
            <Dash accent={pro} />
            <span>{i}</span>
          </li>
        ))}
      </ul>
    </div>
  )
}

function Code({ children }) {
  return <div className="lp-code doc-code"><pre>{children}</pre></div>
}

function Step({ label, children }) {
  return (
    <div className="lp-glass flex min-w-0 flex-col gap-3 rounded-[14px] p-5 sm:p-6">
      <div className="text-[15px] font-semibold" style={{ color: 'var(--lp-heading)' }}>{label}</div>
      {children}
    </div>
  )
}

export default function ProPage() {
  return (
    <SitePage tag="PLANURI">
      <PageHead kicker="Planuri" title="Planuri">
        Paianjenul răspunde la întrebări despre firmele din România din registrul comerțului (ONRC) și din
        bilanțurile depuse la ANAF, pe site, din asistenți AI precum Claude și prin API.
      </PageHead>

      <div className="mt-10 grid items-stretch gap-4 [grid-template-columns:repeat(auto-fit,minmax(min(100%,320px),1fr))]">
        <Plan name="Gratuit" price="0 EUR" items={[
          'Pe site: căutare, fișa firmei, administratori, grafic financiar',
          'Din asistenți AI și prin API: 5 verificări pe zi (fișa firmei, bilanțuri, conexiuni, sancțiuni, firmele unei persoane); căutarea de firme și verificarea TVA fără limită',
          'Aceeași firmă sau persoană întrebată de mai multe ori în aceeași zi se numără o singură dată',
        ]} />
        <Plan pro name="Pro" price="15 EUR" note="/ lună, primele 3 luni, apoi 29 EUR" items={[
          'Tot ce e în planul gratuit',
          'Din asistenți AI și prin API: 100 de firme pe zi (aceeași firmă se numără o singură dată pe zi)',
          'Explorare avansată: clasamente filtrate după județ, CAEN, cifră de afaceri și angajați, pe site și din asistenți',
          'Vederea din satelit a localității sediului, pe site și din asistenți',
          'Din asistenți și API: lista completă a firmelor active dintr-un județ după activitate (CAEN), inclusiv microîntreprinderile',
          'Din asistenți și API: firmele unei persoane cu cifrele lor și totalul (cifră de afaceri, rezultat, angajați)',
          'Pânza completă, raport PDF, export și import JSON, monitorizare și alerte pe email',
        ]} />
      </div>
      <p className="m-0 mt-5 max-w-[90ch] text-[14px] leading-[1.6]" style={{ color: 'var(--lp-dim)' }}>
        Abonamentul se face și se administrează din <a href="/cont" className="doc-link">contul tău</a>.
        Anulezi oricând; detaliile sunt în <a href={TERMS_URL} className="doc-link">termeni</a>.
      </p>

      <section className="mt-[clamp(48px,7vw,80px)] flex flex-col gap-6 border-t pt-[clamp(40px,6vw,64px)] text-[14.5px] leading-[1.6]" style={{ borderColor: 'var(--lp-line)', color: 'var(--lp-muted)' }}>
        <h2 className="lp-h2">Cum conectezi un asistent AI</h2>
        <div className="grid gap-4 [grid-template-columns:repeat(auto-fit,minmax(min(100%,420px),1fr))]">
          <Step label="Claude (claude.ai, Claude Desktop):">
            <p className="m-0">Setări, Conectori, Adaugă conector personalizat, cu adresa:</p>
            <Code>{MCP_URL}</Code>
          </Step>
          <Step label="Claude Code:">
            <Code>{'/plugin marketplace add emanueltns/paianjenul-plugin\n/plugin install paianjenul@paianjenul'}</Code>
            <p className="m-0">sau direct, fără plugin:</p>
            <Code>{`claude mcp add --transport http paianjenul ${MCP_URL}`}</Code>
          </Step>
          <Step label="Linia de comandă:">
            <p className="m-0">creează o cheie API în <a href="/cont" className="doc-link">cont</a>, apoi</p>
            <Code>{'npx paianjenul login\nnpx paianjenul company 14399840'}</Code>
          </Step>
          <Step label="API:">
            <p className="m-0">creează o cheie în <a href="/cont" className="doc-link">cont</a> și trimite-o ca <span className="lp-mono text-[13px]" style={{ color: 'var(--lp-text)' }}>Authorization: Bearer</span>:</p>
            <Code>{'curl -H "Authorization: Bearer pj_..." https://www.paianjenul.ro/api/v1/company/14399840'}</Code>
          </Step>
        </div>
        <p className="m-0 max-w-[90ch]">
          La prima folosire, asistentul deschide o pagină paianjenul.ro unde intri în cont cu un cod primit pe email
          și confirmi accesul. Îl poți revoca oricând din cont. Ce date circulă: vezi{' '}
          <a href={`${PRIVACY_URL}#asistenti-ai`} className="doc-link">politica de confidențialitate</a>.
        </p>
      </section>
      <AccountDialog />
    </SitePage>
  )
}
