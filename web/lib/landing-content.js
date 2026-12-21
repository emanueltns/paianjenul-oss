import { PRIVACY_URL, PUBLIC_DATA_URL, TERMS_URL } from './legal-links'

// Copy and hero-graph data for the landing (task 747, design "C Detective").
// Ported from the design's paianjenul-data.js, then corrected against the
// live product: sanctions come from our own EU/UN/OFAC index (no
// OpenSanctions), the free plan includes 5 assistant/API checks a day, and
// the yearly plan is the real 290 EUR Stripe product sold on /cont.

// Measured on 2026-08-26 against the August 2026 ONRC drop that
// paianjenul-api serves (onrc.db): 4202257 firms, 2106649 distinct
// administrators and legal representatives, 3679178 person-to-firm links.
// The firm count refreshes from /api/corpus; the other two have no endpoint
// yet, so they carry the as-of month instead of pretending to be live.
export const CORPUS = { firms: 4202257, people: 2106649, links: 3679178 }

// financials.db carries 2020 through 2025.
export const FIN_FROM = 2020
export const FIN_TO = 2025
const FIN_YEARS = FIN_TO - FIN_FROM + 1

export const MCP_URL = 'https://www.paianjenul.ro/mcp'

export function formatMillions(n, lang) {
  const v = (n / 1e6).toFixed(2)
  return lang === 'ro' ? `${v.replace('.', ',')} mil.` : `${v}M`
}

export const CONTENT = {
  ro: {
    nav: { how: 'Cum funcționează', ai: 'AI & API', pricing: 'Prețuri', open: 'Deschide platforma', openShort: 'Platforma' },
    theme: { auto: 'Temă automată după oră', light: 'Temă luminoasă', dark: 'Temă întunecată' },
    hero: {
      caseOpen: 'Dosar deschis',
      kicker: 'Registrul comerțului, văzut ca o pânză',
      h1a: 'Știi cu cine faci', h1b: 'afaceri?',
      sub: 'Caută orice firmă din România. Vezi cine o conduce, în ce alte firme apar aceiași oameni, cum stă financiar și dacă figurează pe liste de sancțiuni.',
      placeholder: 'Firmă, CUI, persoană', aria: 'Caută o firmă după nume sau CUI, ori o persoană după nume', cta: 'Caută gratuit', ctaShort: 'Caută',
      sources: 'Date oficiale', free: 'Căutarea și fișa firmei sunt gratuite',
      searchError: 'Indexul nu răspunde acum. Încearcă din nou peste câteva secunde.',
      exhibit: 'Proba 01', graphLabel: 'Harta conexiunilor', live: 'LIVE',
      caption: 'Exemplu real: o firmă, administratorul ei și celelalte firme în care apare. Apasă pe orice nod.',
      company: 'Firmă', person: 'Persoană', links: 'legături', openNode: 'Continuă în platformă',
    },
    stats: [
      { key: 'firms', label: 'firme din toată România', note: 'aduse la zi lunar' },
      { key: 'people', label: 'administratori și reprezentanți', note: 'din actele firmelor' },
      { key: 'links', label: 'legături persoană-firmă', note: 'firele pânzei' },
      { key: 'years', num: `${FIN_YEARS} ani`, label: 'de bilanțuri financiare', note: `${FIN_FROM} până în ${FIN_TO}` },
    ],
    src: {
      kicker: 'Sursele', source: 'SURSĂ', note: 'NOTĂ',
      title: 'Date oficiale, adunate într-un singur loc',
      body: 'Registrul comerțului, bilanțurile ANAF și listele internaționale de sancțiuni, aduse la zi automat și legate într-o singură pânză, ca să nu le cauți tu în trei locuri.',
      cells: [
        { t: 'ONRC', d: 'Firme, sedii, administratori' },
        { t: 'ANAF', d: 'Bilanțuri, TVA, angajați' },
        { t: 'Sancțiuni', d: 'UE · ONU · OFAC' },
      ],
      notePre: 'Pânza arată ', noteBold: 'cine conduce împreună', notePost: ', nu cine deține. Nu publicăm scoruri de risc și nu tragem concluzii juridice: datele sunt oficiale, concluzia e a ta.',
    },
    how: {
      kicker: 'Metoda', title: 'Cum funcționează',
      steps: [
        { n: '01', title: 'Caută firma', body: 'Nume, CUI sau numele unei persoane. Fișa apare imediat: stare, sediu, administratori, cifre.', pro: false },
        { n: '02', title: 'Trage de fir', body: 'Deschide harta conexiunilor: oamenii din actele firmei și toate celelalte firme în care apar aceiași oameni.', pro: false },
        { n: '03', title: 'Stai cu ochii pe pânză', body: 'Urmărești firmele care te interesează și primești alertă când se schimbă ceva: administrator nou, insolvență, radiere.', pro: true },
      ],
    },
    ai: {
      kicker: 'Pentru AI și dezvoltatori', title: 'Paianjenul în asistentul tău AI',
      body: 'Întreabă Claude despre orice firmă din România și primești răspunsul din registrul comerțului, bilanțurile ANAF și listele de sancțiuni, cu sursa citată. 5 verificări pe zi gratuit.',
      items: [
        { k: 'claude', title: 'Claude.ai și Desktop', body: 'Setări, Conectori, conector personalizat:', code: MCP_URL },
        { k: 'code', title: 'Claude Code', body: 'Pluginul, cu tot cu un ghid de verificare a partenerilor:', code: '/plugin marketplace add emanueltns/paianjenul-plugin\n/plugin install paianjenul@paianjenul' },
        { k: 'api', title: 'Terminal și API', body: 'O cheie din contul tău, apoi din terminal sau ca JSON prin API:', code: 'npx paianjenul company 14399840\nGET /api/v1/company/{cui}' },
      ],
      more: 'Fișa firmei, bilanțuri, TVA, sancțiuni, conexiuni, firmele unei persoane; cu Pro și liste complete pe județ și activitate.',
      moreLink: 'Toate funcțiile și planurile', copy: 'Copiază', copied: 'Copiat ✓', copyFailed: 'Selectează și copiază',
    },
    pr: {
      kicker: 'Prețuri', title: 'Prețuri simple',
      body: 'Căutarea și fișa firmei rămân gratuite pentru toată lumea. Pro există pentru cei care investighează des și vor să fie anunțați când pânza se mișcă.',
      monthly: 'Lunar', yearly: 'Anual',
      free: {
        name: 'Gratuit', price: '0 EUR', note: 'pentru totdeauna', cta: 'Începe fără cont',
        features: [
          'Căutare nelimitată de firme și persoane',
          'Fișa firmei și administratorii ei',
          `Grafic financiar, ${FIN_YEARS} ani`,
          'Harta conexiunilor, 2 niveluri',
          'Din asistenți AI și prin API: 5 verificări pe zi',
        ],
      },
      pro: {
        name: 'Pro', badge: 'Cel mai popular', cta: 'Vreau Pro',
        m: { price: '15 EUR', unit: '/ lună', note: 'primele 3 luni, apoi 29 EUR / lună' },
        y: { price: '290 EUR', unit: '/ an', note: 'echivalent 24 EUR / lună' },
        features: [
          'Pânza completă: expansiune automată, nelimitată',
          'Explorare avansată: filtre după județ, CAEN, cifră de afaceri și angajați, export Excel',
          'Verificare live TVA (VIES) și vedere din satelit a sediului',
          'Raport de verificare PDF, cu tot cu surse',
          'Export și import al investigației în JSON structurat',
          'Verificare sancțiuni în masă, pe o listă de CUI-uri',
          'Istoric: ce s-a schimbat în firmă, lună de lună',
          'Monitorizare și alerte pe email',
          'Din asistenți AI și prin API: 100 de firme pe zi',
        ],
      },
      team: {
        name: 'Echipe și API', from: 'de la', price: '40 EUR', unit: '/ lună', note: 'facturare pe firmă', cta: 'Vorbește cu noi',
        features: ['Tot ce e în Pro, pentru 5 sau mai mulți utilizatori', 'Acces API pentru sistemele voastre', 'Verificări în masă, programate', 'Suport dedicat'],
      },
      finePre: 'Prețurile Pro sunt finale: nu suntem plătitori de TVA, deci nu se adaugă TVA. Tariful de ', fineBold: '15 EUR pe lună se aplică primele 3 luni', finePost: ', după care abonamentul continuă la 29 EUR pe lună până la anulare. Planul anual nu are treaptă introductivă.',
    },
    close: {
      title: 'Îți place Paianjenul?', body: 'Lasă un email și primești un mesaj când apar funcționalități noi. Fără spam.',
      teamsTitle: 'Spune-ne de câte locuri aveți nevoie', teamsBody: 'Lasă un email de firmă și revenim cu o ofertă pentru echipă, inclusiv accesul API.',
      placeholder: 'adresa@firma.ro', aria: 'Adresa ta de email', cta: 'Abonează-mă', thanks: 'Mulțumim ✓',
      error: 'Eroare la abonare', network: 'Eroare de conexiune',
    },
    foot: {
      copy: '© 2026 paianjenul.ro. Date publice, citite din registrul comerțului.',
      cookies: 'Setări cookie',
      links: [
        { label: 'Platforma', href: '/investigate' },
        { label: 'Prețuri', href: '#preturi' },
        { label: 'Cereri', href: '/cereri' },
        { label: 'Termeni', href: TERMS_URL },
        { label: 'Confidențialitate', href: PRIVACY_URL },
        { label: 'Date publice', href: PUBLIC_DATA_URL },
      ],
    },
  },
  en: {
    nav: { how: 'How it works', ai: 'AI & API', pricing: 'Pricing', open: 'Open the platform', openShort: 'Open' },
    theme: { auto: 'Theme follows the time of day', light: 'Light theme', dark: 'Dark theme' },
    hero: {
      caseOpen: 'Case open',
      kicker: 'The trade register, seen as a web',
      h1a: 'Do you know who you do', h1b: 'business with?',
      sub: 'Look up any company in Romania. See who runs it, which other companies the same people appear in, how it is doing financially and whether it shows up on sanctions lists.',
      placeholder: 'Company, CUI, person', aria: 'Search a company by name or tax ID, or a person by name', cta: 'Search free', ctaShort: 'Search',
      sources: 'Official data', free: 'Search and company profiles are free',
      searchError: 'The index is not responding right now. Try again in a few seconds.',
      exhibit: 'Exhibit 01', graphLabel: 'Connection map', live: 'LIVE',
      caption: 'A real example: a company, its administrator and the other companies they appear in. Click any node.',
      company: 'Company', person: 'Person', links: 'connections', openNode: 'Continue in the platform',
    },
    stats: [
      { key: 'firms', label: 'companies across Romania', note: 'refreshed monthly' },
      { key: 'people', label: 'administrators and representatives', note: 'from company filings' },
      { key: 'links', label: 'person-company links', note: 'the threads of the web' },
      { key: 'years', num: `${FIN_YEARS} years`, label: 'of financial statements', note: `${FIN_FROM} to ${FIN_TO}` },
    ],
    src: {
      kicker: 'Sources', source: 'SOURCE', note: 'NOTE',
      title: 'Official data, in one place',
      body: 'The trade register, ANAF financial statements and international sanctions lists, refreshed automatically and linked into a single web, so you do not have to search three places.',
      cells: [
        { t: 'ONRC', d: 'Companies, addresses, administrators' },
        { t: 'ANAF', d: 'Financials, VAT, headcount' },
        { t: 'Sanctions', d: 'EU · UN · OFAC' },
      ],
      notePre: 'The web shows ', noteBold: 'who runs companies together', notePost: ', not who owns them. We publish no risk scores and draw no legal conclusions: the data is official, the conclusion is yours.',
    },
    how: {
      kicker: 'Method', title: 'How it works',
      steps: [
        { n: '01', title: 'Find the company', body: 'Name, tax ID or a person\'s name. The profile appears instantly: status, address, administrators, numbers.', pro: false },
        { n: '02', title: 'Pull the thread', body: 'Open the connection map: the people in the company’s filings and every other company those people appear in.', pro: false },
        { n: '03', title: 'Watch the web', body: 'Follow the companies you care about and get an alert when something changes: new administrator, insolvency, dissolution.', pro: true },
      ],
    },
    ai: {
      kicker: 'For AI and developers', title: 'Paianjenul in your AI assistant',
      body: 'Ask Claude about any Romanian company and get answers from the trade register, ANAF financials and sanctions lists, with sources cited. 5 free checks per day.',
      items: [
        { k: 'claude', title: 'Claude.ai and Desktop', body: 'Settings, Connectors, custom connector:', code: MCP_URL },
        { k: 'code', title: 'Claude Code', body: 'The plugin, including a partner-vetting guide:', code: '/plugin marketplace add emanueltns/paianjenul-plugin\n/plugin install paianjenul@paianjenul' },
        { k: 'api', title: 'Terminal and API', body: 'A key from your account, then from the terminal or as JSON over the API:', code: 'npx paianjenul company 14399840\nGET /api/v1/company/{cui}' },
      ],
      more: 'Company profile, financials, VAT, sanctions, connections, a person’s companies; with Pro, full lists by county and industry.',
      moreLink: 'All features and plans', copy: 'Copy', copied: 'Copied ✓', copyFailed: 'Select and copy',
    },
    pr: {
      kicker: 'Pricing', title: 'Simple pricing',
      body: 'Search and company profiles stay free for everyone. Pro is for people who investigate often and want to know when the web moves.',
      monthly: 'Monthly', yearly: 'Yearly',
      free: {
        name: 'Free', price: '0 EUR', note: 'forever', cta: 'Start without an account',
        features: [
          'Unlimited company and person search',
          'Company profile and its administrators',
          `Financial chart, ${FIN_YEARS} years`,
          'Connection map, 2 levels',
          'From AI assistants and the API: 5 checks per day',
        ],
      },
      pro: {
        name: 'Pro', badge: 'Most popular', cta: 'Get Pro',
        m: { price: '15 EUR', unit: '/ month', note: 'first 3 months, then 29 EUR / month' },
        y: { price: '290 EUR', unit: '/ year', note: 'equivalent to 24 EUR / month' },
        features: [
          'The full web: automatic, unlimited expansion',
          'Advanced explorer: filter by county, NACE, revenue and headcount, Excel export',
          'Live VAT check (VIES) and satellite view of the address',
          'PDF due-diligence report, with sources',
          'Export and import investigations as structured JSON',
          'Bulk sanctions screening on a list of tax IDs',
          'History: what changed in the company, month by month',
          'Monitoring and email alerts',
          'From AI assistants and the API: 100 companies per day',
        ],
      },
      team: {
        name: 'Teams & API', from: 'from', price: '40 EUR', unit: '/ month', note: 'invoiced to your company', cta: 'Talk to us',
        features: ['Everything in Pro, for 5 or more users', 'API access for your systems', 'Scheduled bulk checks', 'Dedicated support'],
      },
      finePre: 'Pro prices are final: we are not registered for VAT, so no VAT is added. The ', fineBold: '15 EUR monthly rate applies for the first 3 months', finePost: ', after which the subscription continues at 29 EUR per month until cancelled. The yearly plan has no introductory rate.',
    },
    close: {
      title: 'Like Paianjenul?', body: 'Leave your email and we will let you know when new features ship. No spam.',
      teamsTitle: 'Tell us how many seats you need', teamsBody: 'Leave a company email and we will come back with a team offer, API access included.',
      placeholder: 'you@company.com', aria: 'Your email address', cta: 'Subscribe', thanks: 'Thank you ✓',
      error: 'Could not subscribe', network: 'Connection error',
    },
    foot: {
      copy: '© 2026 paianjenul.ro. Public data, read from the trade register.',
      cookies: 'Cookie settings',
      links: [
        { label: 'Platform', href: '/investigate' },
        { label: 'Pricing', href: '#preturi' },
        { label: 'Requests', href: '/cereri' },
        { label: 'Terms', href: TERMS_URL },
        { label: 'Privacy', href: PRIVACY_URL },
        { label: 'Public data', href: PUBLIC_DATA_URL },
      ],
    },
  },
}

// NORDIS PROPERTY SERVICES SRL and three firms that share its special
// administrator: real ONRC company rows, every status a bare registry label.
// The person is shown by role only, with no name: a landing page is public,
// and the site shows names to nobody without a plan. No judicial administrator or liquidator is a
// node: that is a court appointment shared with hundreds of unrelated firms.
// x/y are percentages of the exhibit board. Statuses refresh live from the
// index on load; `en` translates the labels we know.
export const HERO_GRAPH = {
  nodes: [
    { id: 'np', kind: 'company', x: 50, y: 18, cui: 43301023, name: 'NORDIS PROPERTY SERVICES S.R.L.', status: 'Insolvență' },
    { id: 'pg', kind: 'person', x: 50, y: 47, name: 'ADMINISTRATOR COMUN', fullName: 'Administrator comun', initials: 'A', href: '/investigate?cui=43301023', role: { ro: 'administrator special', en: 'special administrator' } },
    { id: 'nh', kind: 'company', x: 18, y: 80, cui: 41758950, name: 'NORDIS HOTEL S.R.L.', status: 'Este sub incidența legii nr. 85/2014' },
    { id: 'md', kind: 'company', x: 50, y: 80, cui: 43470502, name: 'MAPP DEVELOPMENT S.R.L.', status: 'În funcțiune' },
    { id: 'nhe', kind: 'company', x: 82, y: 80, cui: 43314643, name: 'NORDIS HERASTRAU S.R.L.', status: 'Este sub incidența legii nr. 85/2014' },
  ],
  edges: [['np', 'pg'], ['pg', 'nh'], ['pg', 'md'], ['pg', 'nhe']],
  initial: 'pg',
}

// The registry's long labels do not fit a paper note three-abreast.
export function shortStatus(status, lang) {
  if (!status) return ''
  const ro = status
    .replace(/^Este sub incidența legii nr\.?\s*/i, 'sub L.')
    .replace(/^Întrerupere temporară de activitate$/i, 'activitate întreruptă')
  if (lang === 'ro') return ro
  const en = {
    'Insolvență': 'Insolvency',
    'În funcțiune': 'Operating',
    'Radiată': 'Dissolved',
    'Faliment': 'Bankruptcy',
    'activitate întreruptă': 'activity suspended',
  }
  if (en[ro]) return en[ro]
  if (ro.startsWith('sub L.')) return ro.replace('sub L.', 'under L.')
  return ro
}

// ok / warn / bad, the tone of a paper note's status line.
export function statusTone(status) {
  if (/insolven|faliment|radiat/i.test(status || '')) return 'bad'
  if (/incidența legii|întrerupere|inactiv/i.test(status || '')) return 'warn'
  return 'ok'
}
