'use client'

import { useState, useEffect, useRef, useCallback } from 'react'
import { useRouter } from 'next/navigation'
import { Loader2 } from 'lucide-react'
import LiveStats from '@/components/live-stats'
import { CookieSettingsLink } from '@/components/cookie-consent'
import { AccountDialog, openAccountDialog } from '@/components/account'
import ExhibitGraph from '@/components/landing/exhibit-graph'
import ThemeToggle from '@/components/landing/theme-toggle'
import { CONTENT, CORPUS, formatMillions, statusTone } from '@/lib/landing-content'
import { consentText } from '@/lib/newsletter-consent'
import { THEME_KEY, LANG_KEY, THEME_BOOT_SCRIPT, resolveTheme, readStored, writeStored } from '@/lib/landing-theme'
import LogoMark from '@/components/brand/logo-mark'
import MadeWith from '@/components/site/made-with'

const WRAP = 'mx-auto max-w-[1200px] px-4 sm:px-[clamp(20px,4vw,48px)]'
const SECTION_PAD = 'py-[clamp(56px,7vw,96px)]'

function Dash({ accent }) {
  return <span aria-hidden="true" className={`lp-dash${accent ? ' lp-dash-accent' : ''}`} />
}

export default function LandingPage() {
  const router = useRouter()
  const rootRef = useRef(null)

  const [lang, setLang] = useState('ro')
  const [themeMode, setThemeMode] = useState('auto')
  const t = CONTENT[lang]

  const [query, setQuery] = useState('')
  const [results, setResults] = useState([])
  const [searching, setSearching] = useState(false)
  const [searchError, setSearchError] = useState(false)
  const [highlight, setHighlight] = useState(-1)
  const searchBoxRef = useRef(null)

  const [firmCount, setFirmCount] = useState(CORPUS.firms)
  const [yearly, setYearly] = useState(false)
  const [copied, setCopied] = useState(null)
  const copyTimer = useRef(null)

  const [interest, setInterest] = useState(null) // 'teams' | null
  const [subEmail, setSubEmail] = useState('')
  const [subStatus, setSubStatus] = useState(null) // 'loading' | 'success' | 'error'
  const [subMessage, setSubMessage] = useState('')
  const [subNewsletter, setSubNewsletter] = useState(false)
  const interestRef = useRef(null)

  // Preferences live in localStorage, so they are read only after hydration:
  // the server always renders RO and lets the boot script pick the theme.
  useEffect(() => {
    const storedLang = readStored(LANG_KEY)
    if (storedLang === 'en' || storedLang === 'ro') setLang(storedLang)
    const storedTheme = readStored(THEME_KEY)
    if (storedTheme === 'light' || storedTheme === 'dark') setThemeMode(storedTheme)
  }, [])

  useEffect(() => { document.documentElement.lang = lang }, [lang])

  // The boot script does not re-run on a client navigation back to /, so the
  // attribute is also applied here; in auto mode it follows the clock.
  useEffect(() => {
    const apply = () => rootRef.current?.setAttribute('data-lp-theme', resolveTheme(themeMode))
    apply()
    if (themeMode !== 'auto') return
    const timer = setInterval(apply, 60000)
    return () => clearInterval(timer)
  }, [themeMode])

  const changeLang = useCallback(next => { setLang(next); writeStored(LANG_KEY, next) }, [])
  const changeTheme = useCallback(next => { setThemeMode(next); writeStored(THEME_KEY, next) }, [])

  useEffect(() => {
    let live = true
    fetch('/api/corpus')
      .then(r => r.json())
      .then(d => { if (live && d?.success && d.firms) setFirmCount(d.firms) })
      .catch(() => {})
    return () => { live = false; clearTimeout(copyTimer.current) }
  }, [])

  // Company typeahead, straight against the index the platform uses.
  useEffect(() => {
    const q = query.trim()
    const longEnough = /^\d+$/.test(q) ? q.length >= 2 : q.length >= 3
    if (!longEnough) { setResults([]); setSearching(false); setSearchError(false); return }

    let live = true
    setSearching(true)
    const timer = setTimeout(() => {
      fetch(`/api/anaf/search?q=${encodeURIComponent(q)}&limit=6`)
        .then(r => r.json())
        .then(d => {
          if (!live) return
          if (d?.success === false) throw new Error(d.error || 'upstream refused')
          setResults(d?.data || [])
          setSearchError(false)
          setHighlight(-1)
        })
        .catch(() => {
          if (!live) return
          setResults([])
          setSearchError(true)
        })
        .finally(() => { if (live) setSearching(false) })
    }, 350)

    return () => { live = false; clearTimeout(timer) }
  }, [query])

  useEffect(() => {
    const onClickAway = e => {
      if (searchBoxRef.current && !searchBoxRef.current.contains(e.target)) { setResults([]); setSearchError(false) }
    }
    document.addEventListener('mousedown', onClickAway)
    return () => document.removeEventListener('mousedown', onClickAway)
  }, [])

  const openCompany = useCallback(cui => router.push(`/investigate?cui=${cui}`), [router])

  const submitSearch = useCallback(e => {
    e?.preventDefault()
    const q = query.trim()
    if (!q) return
    if (highlight >= 0 && results[highlight]) return openCompany(results[highlight].cui)
    if (/^\d{2,10}$/.test(q)) return openCompany(q)
    router.push(`/investigate?q=${encodeURIComponent(q)}`)
  }, [query, highlight, results, openCompany, router])

  const onSearchKeyDown = useCallback(e => {
    if (e.key === 'ArrowDown') { e.preventDefault(); setHighlight(h => Math.min(h + 1, results.length - 1)) }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setHighlight(h => Math.max(h - 1, -1)) }
    else if (e.key === 'Escape') { setResults([]); setHighlight(-1) }
  }, [results.length])

  const copy = useCallback(async (key, text) => {
    let ok = true
    try { await navigator.clipboard.writeText(text) } catch { ok = false }
    setCopied({ key, ok })
    clearTimeout(copyTimer.current)
    copyTimer.current = setTimeout(() => setCopied(null), 1600)
  }, [])

  const askAbout = useCallback(plan => {
    setInterest(plan)
    setSubStatus(null)
    setSubMessage('')
    interestRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' })
    setTimeout(() => interestRef.current?.querySelector('input')?.focus(), 400)
  }, [])

  // The Teams form asks for an offer; the newsletter is its own unticked box
  // there. The plain form is only a newsletter signup, so the line under it
  // is the consent and the button the act of giving it.
  const subSource = interest ? `landing-${interest}` : 'landing'
  const subConsentText = consentText(subSource, lang)

  const handleSubscribe = async e => {
    e.preventDefault()
    if (!subEmail.trim()) return
    setSubStatus('loading')
    try {
      const newsletter = interest ? subNewsletter : true
      const res = await fetch('/api/subscribe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: subEmail, source: subSource, newsletter, consentText: subConsentText })
      })
      const data = await res.json()
      if (res.ok) {
        setSubStatus('success')
        setSubMessage(data.message)
        setSubEmail('')
      } else {
        setSubStatus('error')
        setSubMessage(data.error || t.close.error)
      }
    } catch {
      setSubStatus('error')
      setSubMessage(t.close.network)
    }
  }

  const statNum = s => s.num || formatMillions(s.key === 'firms' ? firmCount : CORPUS[s.key], lang)
  const plan = yearly ? t.pr.pro.y : t.pr.pro.m

  return (
    <div ref={rootRef} className="lp" suppressHydrationWarning>
      <script dangerouslySetInnerHTML={{ __html: THEME_BOOT_SCRIPT }} />

      <nav className="lp-nav sticky top-0 z-30">
        <div className={`${WRAP} lp-nav-row flex items-center gap-1.5 min-[400px]:gap-2.5 sm:gap-5`}>
          <a href="#top" className="flex shrink-0 items-center gap-2 whitespace-nowrap text-[16px] font-bold tracking-[-0.01em] sm:gap-2.5 sm:text-[17px]"
            style={{ color: 'var(--lp-heading)' }} aria-label="paianjenul.ro">
            <LogoMark />
            <span>paianjenul<span className="hidden font-medium sm:inline" style={{ color: 'var(--lp-faint)' }}>.ro</span></span>
          </a>
          <div className="hidden min-w-0 flex-1 justify-end gap-6 whitespace-nowrap text-[14px] font-medium md:flex">
            <a href="#cum" className="lp-link-quiet">{t.nav.how}</a>
            <a href="#ai" className="lp-link-quiet">{t.nav.ai}</a>
            <a href="#preturi" className="lp-link-quiet">{t.nav.pricing}</a>
          </div>
          <div className="flex-1 md:hidden" />
          <div role="group" aria-label="Limba / Language" className="lp-seg shrink-0">
            {['ro', 'en'].map(l => (
              <button key={l} type="button" aria-pressed={lang === l} onClick={() => changeLang(l)}
                className="lp-mono px-[7px] py-1 text-[11.5px] sm:px-[9px]">{l.toUpperCase()}</button>
            ))}
          </div>
          <ThemeToggle mode={themeMode} labels={t.theme} onChange={changeTheme} />
          <a href="/investigate" className="lp-btn flex h-10 shrink-0 items-center gap-2 whitespace-nowrap rounded-lg px-2.5 text-[13.5px] min-[400px]:px-3 sm:gap-2.5 sm:px-4 sm:text-[14px]">
            <span className="sm:hidden">{t.nav.openShort}</span>
            <span className="hidden sm:inline">{t.nav.open}</span>
            <span aria-hidden="true" className="hidden min-[400px]:inline">→</span>
          </a>
        </div>
      </nav>

      <main>
        <header id="top" className="relative border-b" style={{ borderColor: 'var(--lp-line)', background: 'radial-gradient(ellipse 60% 70% at 78% 40%, var(--lp-hero-glow), transparent 70%)' }}>
          <div className={`${WRAP} grid items-center gap-[clamp(40px,5vw,64px)] py-[clamp(40px,7vw,96px)] [grid-template-columns:repeat(auto-fit,minmax(min(100%,440px),1fr))]`}>
            <div className="flex min-w-0 flex-col gap-6 sm:gap-[26px]">
              <div className="lp-mono flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[11px] uppercase tracking-[0.08em] sm:text-[12px]" style={{ color: 'var(--lp-muted)' }}>
                <span className="block h-2 w-2 rounded-full" style={{ background: 'var(--lp-accent)', boxShadow: '0 0 8px var(--lp-accent)' }} />
                <span>{t.hero.caseOpen}</span><span style={{ color: 'var(--lp-sep)' }}>/</span><span>{t.hero.kicker}</span>
              </div>
              <h1 className="m-0 text-[clamp(38px,5.8vw,78px)] font-bold leading-[1.02] tracking-[-0.035em]" style={{ color: 'var(--lp-heading)' }}>
                {t.hero.h1a} <span style={{ color: 'var(--lp-accent)' }}>{t.hero.h1b}</span>
              </h1>
              <p className="m-0 max-w-[52ch] text-[16.5px] leading-[1.6] sm:text-[18px]" style={{ color: 'var(--lp-muted)' }}>{t.hero.sub}</p>

              {/* Views and live counter: same spot as on the previous landing, between the pitch and the search. */}
              <div className="lp-livestats flex">
                <LiveStats />
              </div>

              <div ref={searchBoxRef} className="relative max-w-[560px]">
                <form onSubmit={submitSearch} role="search"
                  className="lp-glass flex gap-1.5 rounded-xl p-1.5"
                  style={{ boxShadow: '0 0 0 4px rgba(232,56,28,0.06), 0 20px 40px var(--lp-shadow)' }}>
                  <span aria-hidden="true" className="lp-mono hidden items-center pl-2 text-[13px] min-[420px]:flex sm:pl-3" style={{ color: 'var(--lp-accent)' }}>&gt;</span>
                  <input value={query} onChange={e => setQuery(e.target.value)} onKeyDown={onSearchKeyDown}
                    placeholder={t.hero.placeholder} aria-label={t.hero.aria} name="q" autoComplete="off"
                    className="lp-mono h-12 min-w-0 flex-1 border-0 bg-transparent px-1.5 text-[15px] outline-none"
                    style={{ color: 'var(--lp-heading)' }} />
                  <button type="submit" className="lp-btn flex shrink-0 items-center gap-2 whitespace-nowrap rounded-lg px-3.5 text-[15px] sm:gap-2.5 sm:px-5">
                    {searching ? <Loader2 size={16} className="animate-spin" aria-hidden="true" /> : null}
                    <span className="sm:hidden">{t.hero.ctaShort}</span>
                    <span className="hidden sm:inline">{t.hero.cta}</span>
                    <span aria-hidden="true">→</span>
                  </button>
                </form>

                {(results.length > 0 || searchError) && (
                  <div className="lp-suggest absolute left-0 right-0 top-full z-20 mt-2 overflow-hidden rounded-xl">
                    {searchError ? (
                      <p className="px-4 py-3 text-[13px]" style={{ color: 'var(--lp-muted-2)' }}>{t.hero.searchError}</p>
                    ) : results.map((r, i) => (
                      <button key={r.cui} type="button" data-active={i === highlight}
                        onMouseEnter={() => setHighlight(i)} onClick={() => openCompany(r.cui)}
                        className="flex w-full items-center gap-3 px-4 py-2.5 text-left">
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-[13.5px]" style={{ color: 'var(--lp-heading)' }}>{r.name}</span>
                          <span className="lp-mono block truncate text-[11px]" style={{ color: 'var(--lp-dim)' }}>
                            CUI {r.cui}{r.county ? ` · ${r.county}` : ''}
                          </span>
                        </span>
                        <span className="lp-mono shrink-0 text-[10.5px]" style={{ color: statusTone(r.statusLabel) === 'ok' ? 'var(--lp-ok)' : 'var(--lp-bad)' }}>
                          {r.statusLabel}
                        </span>
                      </button>
                    ))}
                  </div>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-x-3.5 gap-y-2.5 text-[13px]" style={{ color: 'var(--lp-dim)' }}>
                <span>{t.hero.sources}</span>
                <span className="lp-mono flex flex-wrap gap-1.5 text-[12px]">
                  <span className="lp-chip">ONRC</span>
                  <span className="lp-chip">ANAF</span>
                  <span className="lp-chip">{lang === 'ro' ? 'UE · ONU · OFAC' : 'EU · UN · OFAC'}</span>
                </span>
                <span>· {t.hero.free}</span>
              </div>
            </div>

            <ExhibitGraph t={t} lang={lang} onOpen={href => router.push(href)} />
          </div>
        </header>

        <section className="border-b" style={{ borderColor: 'var(--lp-line)' }} aria-label={lang === 'ro' ? 'Cifre' : 'Numbers'}>
          <div className="mx-auto grid max-w-[1200px] grid-cols-2 lg:grid-cols-4">
            {t.stats.map((s, i) => (
              <div key={s.key} className={`flex flex-col gap-1.5 px-5 py-6 sm:px-[clamp(20px,3vw,32px)] sm:py-[30px] ${i % 2 === 1 ? 'border-l' : ''} ${i >= 2 ? 'border-t lg:border-t-0' : ''} ${i === 2 ? 'lg:border-l' : ''}`}
                style={{ borderColor: 'var(--lp-line)' }}>
                <div className="text-[clamp(26px,3vw,42px)] font-bold leading-[1.05] tracking-[-0.03em] [font-feature-settings:'tnum'_1]" style={{ color: 'var(--lp-heading)' }}>{statNum(s)}</div>
                <div className="text-[13.5px] font-medium sm:text-[14.5px]" style={{ color: 'var(--lp-text)' }}>{s.label}</div>
                <div className="lp-mono text-[10.5px] uppercase tracking-[0.04em] sm:text-[11.5px]" style={{ color: 'var(--lp-accent-ink)' }}>{s.note}</div>
              </div>
            ))}
          </div>
        </section>

        <section className={`${WRAP} ${SECTION_PAD} grid items-center gap-[clamp(32px,5vw,64px)] [grid-template-columns:repeat(auto-fit,minmax(min(100%,420px),1fr))]`}>
          <div className="flex min-w-0 flex-col gap-4">
            <div className="lp-kicker">01 / {t.src.kicker}</div>
            <h2 className="lp-h2">{t.src.title}</h2>
            <p className="m-0 max-w-[52ch] text-[17px] leading-[1.65]" style={{ color: 'var(--lp-muted)' }}>{t.src.body}</p>
          </div>
          <div className="flex min-w-0 flex-col gap-3">
            <div className="grid gap-3 [grid-template-columns:repeat(auto-fit,minmax(150px,1fr))]">
              {t.src.cells.map(c => (
                <div key={c.t} className="lp-glass flex flex-col gap-1.5 rounded-[10px] p-[18px]">
                  <span className="lp-mono text-[10.5px] tracking-[0.08em]" style={{ color: 'var(--lp-faint)' }}>{t.src.source}</span>
                  <b className="text-[18px] font-semibold" style={{ color: 'var(--lp-heading)' }}>{c.t}</b>
                  <span className="text-[13px] leading-[1.45]" style={{ color: 'var(--lp-muted-2)' }}>{c.d}</span>
                </div>
              ))}
            </div>
            <div className="flex items-start gap-3 rounded-[10px] border border-dashed px-[18px] py-4" style={{ borderColor: 'var(--lp-line-3)' }}>
              <span className="lp-mono mt-[3px] shrink-0 text-[11px] font-semibold" style={{ color: 'var(--lp-accent-ink)' }}>{t.src.note}</span>
              <p className="m-0 text-[14.5px] leading-[1.6]" style={{ color: 'var(--lp-muted)' }}>
                {t.src.notePre}<b className="font-semibold" style={{ color: 'var(--lp-heading)' }}>{t.src.noteBold}</b>{t.src.notePost}
              </p>
            </div>
          </div>
        </section>

        <section id="cum" className="scroll-mt-16 border-y" style={{ borderColor: 'var(--lp-line)' }}>
          <div className={`${WRAP} ${SECTION_PAD}`}>
            <div className="lp-kicker mb-3.5">02 / {t.how.kicker}</div>
            <h2 className="lp-h2 mb-9">{t.how.title}</h2>
            <ol className="m-0 grid list-none gap-4 p-0 [grid-template-columns:repeat(auto-fit,minmax(min(100%,260px),1fr))]">
              {t.how.steps.map(st => (
                <li key={st.n} className="lp-glass flex flex-col gap-3.5 rounded-xl p-[26px]">
                  <div className="flex items-center justify-between">
                    <span className="lp-mono text-[28px] font-medium tracking-[-0.02em]" style={{ color: 'var(--lp-accent)' }}>{st.n}</span>
                    {st.pro && (
                      <span className="lp-mono rounded border px-2 py-[3px] text-[11px] font-semibold tracking-[0.06em]" style={{ borderColor: 'var(--lp-accent)', color: 'var(--lp-accent-ink)' }}>PRO</span>
                    )}
                  </div>
                  <h3 className="m-0 mt-1.5 text-[21px] font-semibold tracking-[-0.015em]" style={{ color: 'var(--lp-heading)' }}>{st.title}</h3>
                  <p className="m-0 text-[15px] leading-[1.6]" style={{ color: 'var(--lp-muted)' }}>{st.body}</p>
                </li>
              ))}
            </ol>
          </div>
        </section>

        <section id="ai" className={`${WRAP} ${SECTION_PAD} flex scroll-mt-16 flex-col gap-9`}>
          <div className="grid items-end gap-x-[clamp(32px,5vw,64px)] gap-y-5 [grid-template-columns:repeat(auto-fit,minmax(min(100%,380px),1fr))]">
            <div className="flex flex-col gap-3.5">
              <div className="lp-kicker">03 / {t.ai.kicker}</div>
              <h2 className="lp-h2">{t.ai.title}</h2>
            </div>
            <p className="m-0 max-w-[52ch] text-[16.5px] leading-[1.65]" style={{ color: 'var(--lp-muted)' }}>{t.ai.body}</p>
          </div>
          <div className="grid gap-3.5 [grid-template-columns:repeat(auto-fit,minmax(min(100%,300px),1fr))]">
            {t.ai.items.map(it => {
              const label = copied?.key === it.k ? (copied.ok ? t.ai.copied : t.ai.copyFailed) : t.ai.copy
              return (
                <div key={it.k} className="lp-glass flex min-w-0 flex-col gap-3 rounded-xl p-[22px]">
                  <h3 className="m-0 text-[18px] font-semibold" style={{ color: 'var(--lp-heading)' }}>{it.title}</h3>
                  <p className="m-0 text-[14px] leading-[1.55]" style={{ color: 'var(--lp-muted-2)' }}>{it.body}</p>
                  <div className="lp-code mt-auto overflow-hidden rounded-lg">
                    <pre className="lp-mono m-0 whitespace-pre-wrap break-all p-3.5 text-[12.5px] leading-[1.65]">{it.code}</pre>
                    <button type="button" onClick={() => copy(it.k, it.code)} aria-live="polite"
                      className="lp-mono flex w-full cursor-pointer items-center justify-between border-0 bg-transparent px-3.5 py-[9px] text-[11.5px] font-semibold uppercase tracking-[0.04em]">
                      <span>{label}</span><span aria-hidden="true">⧉</span>
                    </button>
                  </div>
                </div>
              )
            })}
          </div>
          <p className="m-0 max-w-[80ch] text-[14px] leading-[1.6]" style={{ color: 'var(--lp-muted-2)' }}>
            {t.ai.more} <a href="/pro" className="lp-link-accent">{t.ai.moreLink} →</a>
          </p>
        </section>

        <section id="preturi" className="scroll-mt-16 border-t" style={{ borderColor: 'var(--lp-line)' }}>
          <div className={`${WRAP} ${SECTION_PAD}`}>
            <div className="mb-9 flex flex-wrap items-end justify-between gap-6">
              <div className="flex max-w-[620px] flex-col gap-3.5">
                <div className="lp-kicker">04 / {t.pr.kicker}</div>
                <h2 className="lp-h2">{t.pr.title}</h2>
                <p className="m-0 text-[17px] leading-[1.6]" style={{ color: 'var(--lp-muted)' }}>{t.pr.body}</p>
              </div>
              <div role="group" aria-label={t.pr.kicker} className="lp-seg lp-glass !rounded-[9px] !p-1">
                <button type="button" aria-pressed={!yearly} onClick={() => setYearly(false)} className="rounded-md px-4 py-2 text-[14px]">{t.pr.monthly}</button>
                <button type="button" aria-pressed={yearly} onClick={() => setYearly(true)} className="rounded-md px-4 py-2 text-[14px]">{t.pr.yearly} · −17%</button>
              </div>
            </div>

            <div className="grid items-stretch gap-4 [grid-template-columns:repeat(auto-fit,minmax(min(100%,300px),1fr))]">
              <div className="lp-glass flex flex-col gap-[22px] rounded-[14px] p-6 sm:p-7">
                <div className="flex flex-col gap-2">
                  <div className="text-[15px] font-semibold" style={{ color: 'var(--lp-heading)' }}>{t.pr.free.name}</div>
                  <div className="text-[42px] font-bold leading-none tracking-[-0.03em]" style={{ color: 'var(--lp-heading)' }}>{t.pr.free.price}</div>
                  <div className="text-[13px]" style={{ color: 'var(--lp-dim)' }}>{t.pr.free.note}</div>
                </div>
                <ul className="m-0 flex list-none flex-col gap-[11px] p-0">
                  {t.pr.free.features.map(f => (
                    <li key={f} className="flex gap-2.5 text-[14.5px] leading-[1.45]" style={{ color: 'var(--lp-text)' }}><Dash /><span>{f}</span></li>
                  ))}
                </ul>
                <a href="/investigate" className="lp-btn-outline mt-auto flex h-[46px] items-center justify-center gap-2 rounded-lg text-[15px]">{t.pr.free.cta}</a>
              </div>

              <div className="relative flex flex-col gap-[22px] rounded-[14px] p-6 sm:p-7"
                style={{ background: 'var(--lp-pro-bg)', backdropFilter: 'blur(20px) saturate(150%)', WebkitBackdropFilter: 'blur(20px) saturate(150%)', border: '1.5px solid var(--lp-accent)', boxShadow: '0 0 0 6px rgba(232,56,28,0.08), 0 30px 60px var(--lp-shadow)' }}>
                <div className="flex flex-col gap-2">
                  <div className="flex items-center justify-between gap-3">
                    <span className="text-[15px] font-semibold" style={{ color: 'var(--lp-heading)' }}>{t.pr.pro.name}</span>
                    <span className="lp-mono rounded px-[9px] py-1 text-[11px] font-semibold uppercase tracking-[0.06em] text-white" style={{ background: 'var(--lp-btn)' }}>{t.pr.pro.badge}</span>
                  </div>
                  <div className="flex flex-wrap items-baseline gap-2">
                    <span className="text-[42px] font-bold leading-none tracking-[-0.03em]" style={{ color: 'var(--lp-heading)' }}>{plan.price}</span>
                    <span className="text-[14px]" style={{ color: 'var(--lp-muted-2)' }}>{plan.unit}</span>
                  </div>
                  <div className="text-[13px]" style={{ color: 'var(--lp-muted-2)' }}>{plan.note}</div>
                </div>
                <ul className="m-0 flex list-none flex-col gap-[11px] p-0">
                  {t.pr.pro.features.map(f => (
                    <li key={f} className="flex gap-2.5 text-[14.5px] leading-[1.45]" style={{ color: 'var(--lp-text)' }}><Dash accent /><span>{f}</span></li>
                  ))}
                </ul>
                <button type="button" onClick={() => openAccountDialog('upgrade', '/cont')}
                  className="lp-btn mt-auto flex h-[46px] items-center justify-center gap-2 rounded-lg text-[15px]">
                  <span>{t.pr.pro.cta}</span><span aria-hidden="true">→</span>
                </button>
              </div>

              <div className="lp-glass flex flex-col gap-[22px] rounded-[14px] p-6 sm:p-7">
                <div className="flex flex-col gap-2">
                  <div className="text-[15px] font-semibold" style={{ color: 'var(--lp-heading)' }}>{t.pr.team.name}</div>
                  <div className="flex flex-wrap items-baseline gap-2">
                    <span className="text-[14px]" style={{ color: 'var(--lp-dim)' }}>{t.pr.team.from}</span>
                    <span className="text-[42px] font-bold leading-none tracking-[-0.03em]" style={{ color: 'var(--lp-heading)' }}>{t.pr.team.price}</span>
                    <span className="text-[14px]" style={{ color: 'var(--lp-dim)' }}>{t.pr.team.unit}</span>
                  </div>
                  <div className="text-[13px]" style={{ color: 'var(--lp-dim)' }}>{t.pr.team.note}</div>
                </div>
                <ul className="m-0 flex list-none flex-col gap-[11px] p-0">
                  {t.pr.team.features.map(f => (
                    <li key={f} className="flex gap-2.5 text-[14.5px] leading-[1.45]" style={{ color: 'var(--lp-text)' }}><Dash /><span>{f}</span></li>
                  ))}
                </ul>
                <button type="button" onClick={() => askAbout('teams')}
                  className="lp-btn-outline mt-auto flex h-[46px] items-center justify-center gap-2 rounded-lg text-[15px]">{t.pr.team.cta}</button>
              </div>
            </div>
            <p className="m-0 mt-5 max-w-[90ch] text-[13px] leading-[1.6]" style={{ color: 'var(--lp-dim)' }}>
              {t.pr.finePre}<b className="font-semibold" style={{ color: 'var(--lp-text)' }}>{t.pr.fineBold}</b>{t.pr.finePost}
            </p>
          </div>
        </section>

        <section ref={interestRef} className="lp-band" aria-labelledby="lp-close-title">
          <div className={`${WRAP} grid items-center gap-x-[clamp(32px,5vw,64px)] gap-y-6 py-[clamp(48px,6vw,80px)] [grid-template-columns:repeat(auto-fit,minmax(min(100%,380px),1fr))]`}>
            <div className="flex flex-col gap-2.5">
              <h2 id="lp-close-title" className="m-0 text-[clamp(30px,3.6vw,46px)] font-bold leading-[1.05] tracking-[-0.03em]">
                {interest === 'teams' ? t.close.teamsTitle : t.close.title}
              </h2>
              <p className="m-0 text-[16.5px] leading-[1.55]">{interest === 'teams' ? t.close.teamsBody : t.close.body}</p>
            </div>
            <div className="flex min-w-0 flex-col gap-2">
              {subStatus === 'success' ? (
                <p className="lp-band-form m-0 rounded-[10px] px-4 py-4 text-[15px] font-medium text-white" role="status">
                  {t.close.thanks} {subMessage}
                </p>
              ) : (
                <form onSubmit={handleSubscribe} className="lp-band-form flex gap-1.5 rounded-[10px] p-1.5">
                  <input type="email" required value={subEmail} onChange={e => setSubEmail(e.target.value)}
                    placeholder={t.close.placeholder} aria-label={t.close.aria}
                    className="lp-mono h-11 min-w-0 flex-1 border-0 bg-transparent px-3 text-[14px] outline-none" />
                  <button type="submit" disabled={subStatus === 'loading'}
                    className="flex shrink-0 cursor-pointer items-center gap-2 whitespace-nowrap rounded-[7px] border-0 bg-white px-[18px] text-[14.5px] font-semibold text-[#0d0f12] transition-colors hover:bg-[#ecebe8] disabled:opacity-70">
                    {subStatus === 'loading' && <Loader2 size={15} className="animate-spin" aria-hidden="true" />}
                    {t.close.cta}
                  </button>
                </form>
              )}
              {subStatus !== 'success' && (interest ? (
                <label className="flex cursor-pointer items-start gap-2 text-[13px] leading-[1.5] text-white">
                  <input type="checkbox" checked={subNewsletter} onChange={e => setSubNewsletter(e.target.checked)}
                    className="mt-[3px] shrink-0 accent-white" />
                  <span>{subConsentText}</span>
                </label>
              ) : (
                <p className="m-0 text-[13px] leading-[1.5] text-white">{subConsentText}</p>
              ))}
              {subStatus === 'error' && <p className="m-0 text-[13.5px] font-medium text-white" role="alert">{subMessage}</p>}
            </div>
          </div>
        </section>
      </main>

      <AccountDialog />

      <footer>
        <div className={`${WRAP} flex flex-wrap justify-between gap-4 py-6 text-[13px]`} style={{ color: 'var(--lp-dim)' }}>
          <span className="flex items-center gap-2"><LogoMark size={18} />{t.foot.copy}</span>
          <div className="flex flex-wrap gap-x-5 gap-y-2">
            {t.foot.links.map(l => <a key={l.href} href={l.href} className="lp-link-dim">{l.label}</a>)}
            <CookieSettingsLink label={t.foot.cookies} className="lp-link-dim" />
            <MadeWith />
          </div>
        </div>
      </footer>
    </div>
  )
}
