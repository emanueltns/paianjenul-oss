'use client'

import { useState, useCallback, useEffect, useRef, useMemo, memo } from 'react'
import { Panel, PanelGroup, PanelResizeHandle } from 'react-resizable-panels'
import ReactFlow, {
  Background,
  useNodesState, useEdgesState, addEdge,
  Handle, Position,
  ReactFlowProvider, useReactFlow,
  getStraightPath, BaseEdge
} from 'reactflow'
import 'reactflow/dist/style.css'
import dagre from 'dagre'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  Search, Building2, User, ChevronRight, AlertTriangle,
  Download, Upload, Trash2, Plus, Minus, Maximize2, X,
  BarChart3, Network, Route, TrendingUp, Sun, Moon,
  Loader2, MapPin, Calendar, Hash,
  Shield, Users, Briefcase, Eye,
  ChevronDown, ChevronUp, Check, PanelLeft, PanelRight, Menu,
  SkipForward, CheckCircle2, Play, Banknote,
  MessageSquarePlus, Bug, Lightbulb, Sparkles, Filter, Lock
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Badge } from '@/components/ui/badge'
import { ScrollArea } from '@/components/ui/scroll-area'
import { Separator } from '@/components/ui/separator'
import EmailGate from '@/components/email-gate'
import { AccountDialog, WatchButton, isSignedIn, openAccountDialog, useAccount } from '@/components/account'
import { submitRequest } from '@/components/request-form'
import {
  companyId, displayCui, isActiveCompany, ACTIVE_ONLY_KEY, SKIP_PROXIES_KEY, track, formatNumber, formatCurrency,
  anafFetch, useProStatus, captureProKeyFromUrl, fetchFinancialYears, fetchRisk, isPublicCui,
} from '@/lib/investigate-client'
import { ViesBlock, HqSatelliteSection, AdminProfitBlock } from '@/components/investigate/pro-blocks'
import RiskBlock from '@/components/investigate/risk-block'
import SearchHome, { SearchBox } from '@/components/investigate/search-home'
import ResultsList from '@/components/investigate/results-list'
import CompanyCard, { LOCKED_HINT } from '@/components/investigate/company-card'
import PersonCard from '@/components/investigate/person-card'
import NetworkBar from '@/components/investigate/network-bar'
import { SITE_THEME_BOOT } from '@/lib/landing-theme'
import { TILE_PX, hqTileTarget, hqTileUrl, formatCoords, imagerySource } from '@/lib/hq-satellite'
import { isPlaceholderPerson, isProxyRole, hiddenPersonId, shownName } from '@/lib/person-roles'
import { useFeatureFlags } from '@/lib/feature-flags'
import { FREE_SCAN_LEVELS, scanPolicy, levelOf, canExpand, withinReach, firmLevel, nextPauseAt, backfillLevels } from '@/lib/scan-levels'
import { pastLimit, sleepWait } from '@/lib/past-limit'
import {
  Tooltip, TooltipContent, TooltipProvider, TooltipTrigger
} from '@/components/ui/tooltip'
import {
  Dialog, DialogContent, DialogHeader, DialogTitle
} from '@/components/ui/dialog'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { PortalContainer } from '@/components/ui/portal-container'
import SiteHeader from '@/components/site/site-header'
import useSiteTheme from '@/lib/use-site-theme'
import {
  Command, CommandInput, CommandList, CommandEmpty, CommandGroup, CommandItem
} from '@/components/ui/command'
import {
  BarChart, Bar, XAxis, YAxis, CartesianGrid,
  Tooltip as RechartsTooltip, ResponsiveContainer
} from 'recharts'

const MOBILE_MAX = 820
// While the data server still reads a firm's court cases: ask again this
// many times, this far apart, then leave the retry to the user.
const RISK_REASKS = 3
const RISK_REASK_MS = 8000
// Runs before paint: the landing's theme choice (or the hour) on .lp, and the
// platform attribute the graph and dialogs read.

const queryClient = new QueryClient({
  defaultOptions: { queries: { staleTime: 300000, retry: 1 } }
})

// Normalize name for comparison: strip diacritics, lowercase, split into sorted words
const normalizeNameWords = (name) => {
  return name
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/[-]+/g, ' ')
    .replace(/[^A-Z\s]+/g, '')
    .trim()
    .split(/\s+/)
    .filter(w => w.length > 1)
}

const getPersonId = (name) => {
  const normalized = name
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')  // ș→s, ț→t, ă→a, â→a, î→i
    .toLowerCase()
    .replace(/[-]+/g, ' ')              // hyphens → spaces so "ovidiu-florin" = "ovidiu florin"
    .replace(/[^a-z0-9\s]+/g, '')
    .trim()
  const words = normalized.split(/\s+/).filter(w => w.length > 0).sort()
  return `person-${words.join('-')}`
}

// A person is the API's personKey (name words + birth day), never the name:
// namesakes are different people. getPersonId(name) survives only for nodes
// saved before keys existed and for responses still cached without one.
const keyedPersonId = (key) => `person-k-${key}`

// The node id for an administrator or a person record. A keyed record reuses
// the node that already holds its key, or an old name-only node already linked
// to the same company (an autosave from before keys); otherwise it gets its own.
// An objector has neither name nor key: addCompanyFromData stores the node id
// of their one firm on the entry.
const personNodeId = (nodes, p, companyCui = null) => {
  if (p.hidden) return p.nodeId || null
  if (!p.personKey) return getPersonId(p.name)
  const byKey = nodes.find(n => n.type === 'person' && n.data?.personKey === p.personKey)
  if (byKey) return byKey.id
  // Old name-only nodes predate keys and locks, so a locked person has none.
  if (companyCui != null && p.name) {
    const legacyId = getPersonId(p.name)
    const legacy = nodes.find(n => n.id === legacyId && !n.data?.personKey &&
      (n.data?.connectedCompanies || []).some(c => String(c.cui) === String(companyCui)))
    if (legacy) return legacy.id
  }
  return keyedPersonId(p.personKey)
}

const personFields = (p) => (p.personKey ? { personKey: p.personKey, birthPlace: p.birthPlace || null, dated: !!p.dated } : {})

// An administrator the board can follow from firm to firm: a named person, or
// a locked one (a viewer without Pro gets initials and the key, name-lock.js).
// An objector has neither and stays on their one firm.
const traceablePerson = (a) => !a.hidden && (a.locked ? !!a.personKey : !isPlaceholderPerson(a.name))

// Where a person node's search records come from. A locked node is read by
// key through the firm it was drawn from, so no name is sent or received.
const personRecordsRequest = (d) => (d.locked
  ? { cacheKey: `key:${d.personKey}`, url: `/api/anaf/person-firms?cui=${encodeURIComponent(d.anchorCui)}&key=${encodeURIComponent(d.personKey)}` }
  : { cacheKey: d.name.trim().toLowerCase(), url: `/api/anaf/search/people?q=${encodeURIComponent(d.name.trim())}&limit=30` })

// From the /search/people records for a name, the ones that are this node's
// person. A keyed node takes only its own record. A PFA holder is known only by
// name, so no record is theirs. An old node without a key takes the same-name
// record that already holds one of its firms, or the only same-name record;
// with several namesakes and no shared firm it takes none rather than merge.
const recordsForPersonNode = (records, nodeData) => {
  const key = nodeData?.personKey
  if (key) return key.startsWith('pfa-') ? [] : records.filter(r => r.personKey === key)
  const words = new Set(normalizeNameWords(nodeData?.name || ''))
  const same = records.filter(r => {
    const rw = new Set(normalizeNameWords(r.name))
    return rw.size === words.size && [...words].every(w => rw.has(w))
  })
  const cuis = new Set((nodeData?.connectedCompanies || []).map(c => String(c.cui)))
  const linked = same.filter(r => (r.companies || []).some(c => cuis.has(String(c.companyCui))))
  if (linked.length) return linked.slice(0, 1)
  return same.length === 1 ? same : []
}

// The person nodes every firm on the canvas lists only as a representative
// or a liquidator. Read from each firm's own administrator list: the node's
// role is just the first one seen. One pass over the firms, so a graph left
// large by an earlier scan stays quick.
const proxyOnlyPersonIds = (nodes) => {
  const roles = new Map()
  for (const c of nodes) {
    if (c.type !== 'company') continue
    for (const a of c.data.administrators || []) {
      const pid = personNodeId(nodes, a, c.data.cui)
      roles.set(pid, [...(roles.get(pid) || []), a.role])
    }
  }
  return new Set([...roles].filter(([, rs]) => rs.every(isProxyRole)).map(([pid]) => pid))
}

// The next person a scan may open. Those past the plan's last level are
// dropped from the queue and remembered for Free's closing line.
const nextScanItem = (state, queue) => {
  while (queue.length > 0) {
    const candidate = queue.shift()
    if (state.scannedPersons.has(candidate.personId)) continue
    if (candidate.depth >= state.policy.maxLevel) { state.beyondReach.add(candidate.personId); continue }
    return candidate
  }
  return null
}

const ofMaxLevel = (policy) => (Number.isFinite(policy.maxLevel) ? `/${policy.maxLevel}` : '')

// A throttled answer read as "no firms" cut webs short (lib/past-limit.js).
const fetchPastLimit = (url, opts, wait) => pastLimit(() => anafFetch(url, opts), wait)

// The board's waiter: two waits per read, since one minute clears the limit
// and nothing on the board can stop a load that never ends. `setThrottled`
// shows the wait on the canvas.
const waitOutLimit = (setThrottled) => {
  let left = 2
  return async (seconds) => {
    if (left-- <= 0) return false
    setThrottled(true)
    await new Promise(r => setTimeout(r, seconds * 1000))
    setThrottled(false)
    return true
  }
}

const capitalizeRole = (role) => {
  if (!role) return 'Necunoscut'
  return role.charAt(0).toUpperCase() + role.slice(1)
}

// ── Email gate + first-party tracking ────────────────────────────────────
// Distinct free company views, then a soft email gate. Every helper fails
// OPEN (storage errors count as unlocked): our bug must never lock a
// visitor out. `paianjenul_sub_done` marks emails collected by the old
// subscribe toast, so those visitors are never asked twice.
const FREE_COMPANY_VIEWS = 3
const GATE_VIEWS_KEY = 'paianjen-gate-views'
const GATE_EMAIL_KEY = 'paianjen-gate-email'

const gateUnlocked = () => {
  try {
    return isSignedIn() || !!localStorage.getItem(GATE_EMAIL_KEY) || localStorage.getItem('paianjenul_sub_done') === '1'
  } catch { return true }
}

const gateViews = () => {
  try {
    const v = JSON.parse(localStorage.getItem(GATE_VIEWS_KEY) || '[]')
    return Array.isArray(v) ? v : []
  } catch { return [] }
}

const recordGateView = (cui) => {
  try {
    const v = gateViews()
    if (!v.includes(String(cui))) {
      v.push(String(cui))
      localStorage.setItem(GATE_VIEWS_KEY, JSON.stringify(v))
    }
  } catch {}
}

// Financial chart bars: recharts paints `fill` as an SVG attribute, which does
// not resolve CSS variables. This is the --lp-accent value, same in both themes.
const ACCENT = '#e8381c'

// Status tone for notes and the node panel. Upstream sends onrcStatusLabel
// through untouched and its casing varies ("In functiune" / "În funcțiune"),
// so the tests are case-insensitive. A struck-off firm earns red, a known
// restriction (seizure, suspension, insolvency) amber; an unrecognised label
// stays neutral rather than reading as risk.
const statusClass = (label, inactive) => {
  const l = (label || '').toLowerCase()
  if (l.includes('radiat') || l.includes('dizolv')) return 'bad'
  if (inactive || /sechestr|suspend|insolv|faliment|lichid|inactiv/.test(l)) return 'warn'
  if (l.includes('func') || l.includes('activ')) return 'ok'
  return ''
}

// Colour, width and arrowheads are decided at render time (styledEdges), so
// edges saved by older builds with gold strokes come out in the new palette too.
const makeEdge = (source, target, label) => ({
  id: `${source}->${target}`,
  source,
  target,
  label,
  type: 'spider',
})

// PFA / Intreprindere Individuala / Familiala detection.
// ONRC reports these without administrators — the entity IS the titular person.
const PFA_LEGAL_FORM_RE = /\bPFA\b|PERSOAN[AĂ] FIZIC[AĂ] AUTORIZAT[AĂ]|[IÎ]NTREPRINDERE (INDIVIDUAL[AĂ]|FAMILIAL[AĂ])|\b(II|IF)\b/
const PFA_NAME_RE = /(^|\s)(PFA|I\.?I\.?|I\.?F\.?)(\s|$)|PERSOANA FIZICA AUTORIZATA|INTREPRINDERE (INDIVIDUALA|FAMILIALA)/

const stripDiacritics = (s) => (s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')

const isPfaLikeByName = (name) => {
  if (!name) return false
  return PFA_NAME_RE.test(stripDiacritics(name).toUpperCase())
}

// The holder's name inside a PFA/II/IF name, as sorted words without the
// legal-form words, so "POPESCU ION PFA" and "Ion Popescu" compare equal
// and "POPESCU ION-ANDREI PFA" does not.
const PFA_FORM_WORDS = new Set(['PFA', 'II', 'IF', 'PERSOANA', 'FIZICA', 'AUTORIZATA', 'INTREPRINDERE', 'INDIVIDUALA', 'FAMILIALA'])
const pfaHolderKey = (name) => normalizeNameWords(name || '').filter(w => !PFA_FORM_WORDS.has(w)).sort().join(' ')

const isPfaLike = (company) => {
  if (!company) return false
  const lf = stripDiacritics(company.legalForm || '').toUpperCase()
  if (lf && PFA_LEGAL_FORM_RE.test(lf)) return true
  return isPfaLikeByName(company.name)
}

const extractPfaOwnerName = (company) => {
  if (!company?.name) return ''
  const cleaned = stripDiacritics(company.name)
    .toUpperCase()
    .replace(/PERSOANA FIZICA AUTORIZATA/g, ' ')
    .replace(/INTREPRINDERE (INDIVIDUALA|FAMILIALA)/g, ' ')
    .replace(/CABINET (MEDICAL|INDIVIDUAL|DE AVOCAT|AVOCAT)/g, ' ')
    .replace(/(^|\s)(PFA|I\.?I\.?|I\.?F\.?)(\s|$)/g, ' ')
    .replace(/["'().,-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  const words = cleaned.split(/\s+/).filter(w => w.length > 1)
  return words.length >= 2 ? words.join(' ') : ''
}

// Where the i-th of `total` people sits around their firm, as an offset from
// the firm note's top-left corner to the person note's top-left corner.
// Person notes are wide and short, so on a wide screen the ring is an
// ellipse, and past eight people every other note steps out to a second ring
// so neighbours never overlap. A phone gets two bowed columns instead, which
// keep the board narrow enough to read at fit. `scale` shrinks the ring for
// large boards.
const COMPANY_NOTE = { w: 168, h: 70 }
const PERSON_NOTE = { w: 200, h: 40 }
const ringOffset = (i, total, scale = 1) => {
  const tall = typeof window !== 'undefined' && window.innerWidth <= MOBILE_MAX
  if (tall) {
    const rows = Math.ceil(total / 2)
    const row = Math.floor(i / 2)
    const yn = rows > 1 ? (row / (rows - 1)) * 2 - 1 : 0
    const side = i % 2 ? 1 : -1
    const dx = (150 + 40 * (1 - yn * yn)) * scale
    return {
      x: COMPANY_NOTE.w / 2 + side * dx - PERSON_NOTE.w / 2,
      y: COMPANY_NOTE.h / 2 + (row - (rows - 1) / 2) * 66 * scale - PERSON_NOTE.h / 2,
    }
  }
  const angle = (-Math.PI / 2) + (2 * Math.PI * i) / Math.max(total, 1)
  const r = (170 + total * 7) * scale * (total > 8 && i % 2 ? 1.45 : 1)
  return {
    x: COMPANY_NOTE.w / 2 + r * 1.45 * Math.cos(angle) - PERSON_NOTE.w / 2,
    y: COMPANY_NOTE.h / 2 + r * Math.sin(angle) - PERSON_NOTE.h / 2,
  }
}

// Auto-layout: a person with several firms heads a block with those firms in a
// grid under them, a person with one firm sits under it, and dagre only
// arranges the blocks. Linking every pair of firms that share a person
// instead (2026-10-25) gave dagre a clique, which it ranks as a chain: one
// administrator's 24 firms became a line thousands of pixels long and the
// board fitted at zoom 0.05, unreadable on a phone and on a desktop.
const LAYOUT = { unitW: 200, gapX: 36, gapY: 40, stackGap: 10, hubGap: 56 }
const getLayoutedElements = (nodes, edges) => {
  if (nodes.length === 0) return { nodes, edges }

  const companies = nodes.filter(n => n.type === 'company')
  const persons = nodes.filter(n => n.type === 'person')

  if (companies.length === 0) return { nodes, edges }

  const byId = new Map(nodes.map(n => [n.id, n]))
  const order = new Map(nodes.map((n, i) => [n.id, i]))
  const personToCompanies = new Map()
  const companyToPersons = new Map()
  for (const e of edges) {
    const src = byId.get(e.source)
    const tgt = byId.get(e.target)
    if (!src || !tgt) continue
    const personId = src.type === 'person' ? src.id : tgt.type === 'person' ? tgt.id : null
    const companyId = src.type === 'company' ? src.id : tgt.type === 'company' ? tgt.id : null
    if (!personId || !companyId) continue
    if (!personToCompanies.has(personId)) personToCompanies.set(personId, new Set())
    personToCompanies.get(personId).add(companyId)
    if (!companyToPersons.has(companyId)) companyToPersons.set(companyId, new Set())
    companyToPersons.get(companyId).add(personId)
  }
  const firmCount = (pid) => personToCompanies.get(pid)?.size || 0
  const tall = typeof window !== 'undefined' && window.innerWidth <= MOBILE_MAX

  // Each firm joins the block of its busiest person; board order breaks ties.
  const hubs = persons.filter(p => firmCount(p.id) >= 2)
  const owned = new Map(hubs.map(h => [h.id, []]))
  const ownerOf = new Map()
  for (const c of companies) {
    let best = null
    for (const pid of companyToPersons.get(c.id) || []) {
      if (!owned.has(pid)) continue
      if (!best || firmCount(pid) > firmCount(best) || (firmCount(pid) === firmCount(best) && order.get(pid) < order.get(best))) best = pid
    }
    ownerOf.set(c.id, best)
    if (best) owned.get(best).push(c)
  }

  // A unit is a firm with the people who run only that firm stacked under it.
  const stacked = new Map(companies.map(c => [c.id, []]))
  for (const p of persons) {
    if (firmCount(p.id) === 1) stacked.get([...personToCompanies.get(p.id)][0])?.push(p)
  }
  const unitH = (c) => COMPANY_NOTE.h + stacked.get(c.id).length * (PERSON_NOTE.h + LAYOUT.stackGap)
  const placeUnit = (c, x, y, parts) => {
    parts.push({ id: c.id, x: x + (LAYOUT.unitW - COMPANY_NOTE.w) / 2, y })
    stacked.get(c.id).forEach((p, i) => parts.push({
      id: p.id, x: x + (LAYOUT.unitW - PERSON_NOTE.w) / 2,
      y: y + COMPANY_NOTE.h + LAYOUT.stackGap + i * (PERSON_NOTE.h + LAYOUT.stackGap),
    }))
  }

  // A phone gets two columns per block so a block fits its width.
  const blocks = []
  const blockOf = new Map()
  for (const h of hubs) {
    const units = owned.get(h.id)
    const cols = Math.max(1, Math.min(units.length, tall ? 2 : Math.ceil(Math.sqrt(units.length * 1.5))))
    const gridW = cols * LAYOUT.unitW + (cols - 1) * LAYOUT.gapX
    const w = Math.max(gridW, PERSON_NOTE.w)
    const parts = [{ id: h.id, x: (w - PERSON_NOTE.w) / 2, y: 0 }]
    let y = PERSON_NOTE.h + LAYOUT.hubGap
    for (let r = 0; r * cols < units.length; r++) {
      const row = units.slice(r * cols, (r + 1) * cols)
      row.forEach((c, i) => placeUnit(c, (w - gridW) / 2 + i * (LAYOUT.unitW + LAYOUT.gapX), y, parts))
      y += Math.max(...row.map(unitH)) + LAYOUT.gapY
    }
    const block = { id: `block:${h.id}`, head: order.get(h.id), w, h: units.length ? y - LAYOUT.gapY : PERSON_NOTE.h, parts }
    blocks.push(block)
    blockOf.set(h.id, block)
    for (const c of units) blockOf.set(c.id, block)
  }
  for (const c of companies) {
    if (ownerOf.get(c.id)) continue
    const parts = []
    placeUnit(c, 0, 0, parts)
    const block = { id: `block:${c.id}`, head: order.get(c.id), w: LAYOUT.unitW, h: unitH(c), parts }
    blocks.push(block)
    blockOf.set(c.id, block)
  }
  for (const p of persons) {
    if (firmCount(p.id) === 1) blockOf.set(p.id, blockOf.get([...personToCompanies.get(p.id)][0]))
  }

  // Edges run from the block that came onto the board first, so the
  // investigation's start sits at the top or the left.
  const arrange = (rankdir) => {
    const g = new dagre.graphlib.Graph()
    g.setDefaultEdgeLabel(() => ({}))
    g.setGraph({ rankdir, nodesep: 60, ranksep: 100, marginx: 30, marginy: 30 })
    for (const b of blocks) g.setNode(b.id, { width: b.w, height: b.h })
    for (const [pid, cids] of personToCompanies) {
      for (const cid of cids) {
        let a = blockOf.get(pid)
        let b = blockOf.get(cid)
        if (!a || !b || a === b) continue
        if (b.head < a.head) [a, b] = [b, a]
        if (!g.hasEdge(a.id, b.id)) g.setEdge(a.id, b.id)
      }
    }
    dagre.layout(g)
    return g
  }
  // A wide screen keeps whichever direction fits it at the larger zoom.
  const fitScale = (g) => Math.min(window.innerWidth / g.graph().width, window.innerHeight * 0.7 / g.graph().height)
  let g = arrange('TB')
  if (!tall && typeof window !== 'undefined') {
    const lr = arrange('LR')
    if (fitScale(lr) > fitScale(g)) g = lr
  }

  const positions = new Map()
  for (const b of blocks) {
    const { x, y } = g.node(b.id)
    for (const part of b.parts) positions.set(part.id, { x: x - b.w / 2 + part.x, y: y - b.h / 2 + part.y })
  }
  // A person with no edge at all goes in a row under the board.
  const bottom = Math.max(...[...positions.values()].map(p => p.y), 0) + 400
  let orphans = 0
  const layoutedNodes = nodes.map(n => {
    const position = positions.get(n.id) || (n.type === 'person' ? { x: (orphans++) * 250, y: bottom } : n.position)
    return { ...n, position }
  })

  return { nodes: layoutedNodes, edges }
}

function SpiderWebIcon({ size = 18, className = '' }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={className}
      stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="12" cy="12" r="10" opacity="0.5" />
      <circle cx="12" cy="12" r="6" opacity="0.7" />
      <circle cx="12" cy="12" r="2.5" />
      <line x1="12" y1="2" x2="12" y2="22" />
      <line x1="2" y1="12" x2="22" y2="12" />
      <line x1="4.93" y1="4.93" x2="19.07" y2="19.07" />
      <line x1="19.07" y1="4.93" x2="4.93" y2="19.07" />
    </svg>
  )
}

// Tiny spider for the edge animation. Painted with currentColor so the
// stylesheet picks the ink per theme (.inv-spider); SVG attributes do not
// resolve CSS variables.
function TinySpider() {
  return (
    <g transform="scale(1.5)">
      <circle r="2.5" fill="currentColor" />
      <line x1="-2" y1="-1" x2="-5" y2="-4" stroke="currentColor" strokeWidth="0.8" />
      <line x1="2" y1="-1" x2="5" y2="-4" stroke="currentColor" strokeWidth="0.8" />
      <line x1="-2.5" y1="0" x2="-5.5" y2="-1" stroke="currentColor" strokeWidth="0.8" />
      <line x1="2.5" y1="0" x2="5.5" y2="-1" stroke="currentColor" strokeWidth="0.8" />
      <line x1="-2.5" y1="0" x2="-5.5" y2="1" stroke="currentColor" strokeWidth="0.8" />
      <line x1="2.5" y1="0" x2="5.5" y2="1" stroke="currentColor" strokeWidth="0.8" />
      <line x1="-2" y1="1" x2="-5" y2="4" stroke="currentColor" strokeWidth="0.8" />
      <line x1="2" y1="1" x2="5" y2="4" stroke="currentColor" strokeWidth="0.8" />
    </g>
  )
}

// Straight thread with a crawling spider. Both ends sit on the note centres
// (see NodeHandles), so the thread runs under the paper to the pin, as in the
// mockup. data._tone (hot | base | faded | path) comes from styledEdges.
const SpiderEdge = memo(function SpiderEdge({ id, sourceX, sourceY, targetX, targetY, data }) {
  const [edgePath] = getStraightPath({ sourceX, sourceY, targetX, targetY })

  // Stagger animation duration for variety
  let hash = 0
  for (let i = 0; i < id.length; i++) hash = ((hash << 5) - hash) + id.charCodeAt(i)
  const duration = 4 + Math.abs(hash % 5) // 4-8s

  return (
    <g className={`inv-edge ${data?._tone || 'hot'}`}>
      <BaseEdge id={id} path={edgePath} />
      <g className="inv-spider">
        <animateMotion dur={`${duration}s`} repeatCount="indefinite" path={edgePath} rotate="auto" />
        <TinySpider />
      </g>
    </g>
  )
})

// BFS shortest path — graph is unweighted so BFS is optimal
function findShortestPath(nodes, edges, startId, endId) {
  const adj = new Map()
  for (const n of nodes) adj.set(n.id, [])
  for (const e of edges) {
    adj.get(e.source)?.push({ neighbor: e.target, edgeId: e.id })
    adj.get(e.target)?.push({ neighbor: e.source, edgeId: e.id })
  }
  const visited = new Set([startId])
  const queue = [{ id: startId, path: [startId], edges: [] }]
  while (queue.length > 0) {
    const { id, path, edges: pathEdges } = queue.shift()
    if (id === endId) return { nodeIds: path, edgeIds: pathEdges }
    for (const { neighbor, edgeId } of (adj.get(id) || [])) {
      if (!visited.has(neighbor)) {
        visited.add(neighbor)
        queue.push({ id: neighbor, path: [...path, neighbor], edges: [...pathEdges, edgeId] })
      }
    }
  }
  return null
}

// Every thread anchors on the note centre: the unnamed handles come first, so
// edges without a handle id resolve to them. "tl" and "sr" keep the ids that
// saved and manually drawn edges reference; they stay draggable on hover for
// manual connections.
const CENTER_HANDLE = { top: '50%', left: '50%', right: 'auto', bottom: 'auto', transform: 'translate(-50%, -50%)' }
function NodeHandles() {
  return (
    <>
      <Handle type="source" position={Position.Bottom} className="inv-h-center" style={CENTER_HANDLE} isConnectable={false} />
      <Handle type="target" position={Position.Top} className="inv-h-center" style={CENTER_HANDLE} isConnectable={false} />
      <Handle type="target" position={Position.Left} id="tl" className="inv-h-edge" />
      <Handle type="source" position={Position.Right} id="sr" className="inv-h-edge" />
    </>
  )
}

// A slight, stable tilt per node so the board reads as pinned paper.
const TILTS = [-1.2, 1.3, -0.6, 1.6, -1.4, 0.9, -1, 1.1, -0.8, 0.5]
const noteTilt = (id) => {
  let h = 0
  for (let i = 0; i < id.length; i++) h = ((h << 5) - h) + id.charCodeAt(i)
  return TILTS[Math.abs(h) % TILTS.length]
}

// Short status for the note: "Sechestru părți sociale/..." becomes
// "Sechestru"; the full ONRC label stays in the tooltip and the side panel.
const shortStatus = (label) => {
  const l = (label || '').trim()
  if (!l) return 'N/A'
  return l.length > 22 ? l.split(/[\s/]+/)[0] : l
}
// "Membru în Consiliul de Supraveghere" reads as "consiliul de supraveghere".
const shortRole = (role) => (role || '').replace(/^membru (î|i)n\s+/i, '').toLowerCase()

const noteState = (data) => [
  data._sel ? 'sel' : '',
  data._hot ? 'hot' : '',
  data._dim ? 'dim' : '',
].join(' ')

const CompanyNode = memo(function CompanyNode({ id, data }) {
  const tone = statusClass(data.statusLabel, data.inactive || data.isInsolvent)
  return (
    <div className={`inv-gnode ${noteState(data)}`} style={{ '--tilt': `${data._sel ? 0 : noteTilt(id)}deg` }}>
      <NodeHandles />
      <span className="pin" aria-hidden="true" />
      <div className="inv-note-co">
        <span className="n">{data.name}</span>
        <span className="s">{displayCui(data.cui)}</span>
        <span className={`st ${tone}`} title={data.statusLabel || ''}>{shortStatus(data.statusLabel)}</span>
      </div>
    </div>
  )
})

const PersonNode = memo(function PersonNode({ id, data }) {
  const count = data.connectedCompanies?.length || 0
  const label = shownName(data)
  const initials = (label || '?').split(/\s+/).filter(Boolean).slice(0, 2)
    .map(w => w[0].toUpperCase()).join('')
  const role = shortRole(data.role)
  return (
    <div className={`inv-gnode ${noteState(data)}`} style={{ '--tilt': `${data._sel ? 0 : noteTilt(id)}deg` }}
      title={data.locked ? LOCKED_HINT : undefined}>
      <NodeHandles />
      <span className="pin" aria-hidden="true" />
      <div className="inv-note-p">
        <span className="inv-ini">{initials}</span>
        <span className="tx">
          <span className="n">{label}{data.locked && <Lock size={10} className="ml-1 inline-block align-baseline opacity-70" aria-label={LOCKED_HINT} />}</span>
          <span className="s">
            {role || 'persoană'}
            {count > 1 && <span className={count >= 3 ? 'risk' : ''}> · {count} firme</span>}
          </span>
        </span>
      </div>
    </div>
  )
})

const nodeTypes = { company: CompanyNode, person: PersonNode }
const edgeTypes = { spider: SpiderEdge }

// Ranked by degree, with the heat-map focus toggle. Opened from the network
// bar's Top conexiuni icon; heat mode itself stays on by default.
function TopConnectionsDialog({ open, setOpen, topNodes, setSelectedNodeId, heatMode, setHeatMode }) {
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent className="bg-[var(--bg-panel)] border-hair max-w-sm">
        <DialogHeader>
          <DialogTitle className="text-base font-semibold text-slate-100 flex items-center gap-2">
            <TrendingUp size={14} /> Top conexiuni din graf
          </DialogTitle>
        </DialogHeader>
        <button type="button" role="switch" aria-checked={heatMode} onClick={() => setHeatMode(!heatMode)}
          className={`flex items-center justify-between rounded-md border px-3 py-2 text-xs ${heatMode ? 'border-gold text-gold bg-gold-dim' : 'border-slate-700 text-slate-400'}`}>
          <span className="flex items-center gap-1.5"><Eye size={12} /> Hartă de căldură (evidențiază nodurile cele mai conectate)</span>
          <span className="font-semibold">{heatMode ? 'Activă' : 'Oprită'}</span>
        </button>
        <ScrollArea className="max-h-[60vh]">
          <div className="space-y-0.5 pr-2">
            {topNodes.length === 0 && <p className="py-4 text-center text-xs text-slate-500">Graful nu are încă legături.</p>}
            {topNodes.map((t, i) => (
              <button key={t.id} type="button"
                className="flex w-full items-center gap-1.5 text-[11px] text-slate-400 cursor-pointer hover-text-gold hover-bg-gold-dim p-1.5 rounded transition-colors text-left"
                onClick={() => { setSelectedNodeId(t.id); setOpen(false) }}>
                <span className="text-gold-soft font-mono w-4 text-right">{i + 1}</span>
                {t.type === 'company' ? <Building2 size={11} className="text-gold shrink-0" /> : <User size={11} className="text-slate-500 shrink-0" />}
                <span className="flex-1 truncate">{t.name}</span>
                <span className="text-gold font-semibold">{t.degree}</span>
              </button>
            ))}
          </div>
        </ScrollArea>
      </DialogContent>
    </Dialog>
  )
}

function GraphPanel({ nodes, edges, onNodesChange, onEdgesChange, onConnect, onNodeClick, onPaneClick, nodeTypes, edgeTypes, loadingCui, throttled, highlightedPath, onDismissPath }) {
  const rf = useReactFlow()
  return (
    <div className="inv-canvas">
      <ReactFlow nodes={nodes} edges={edges} onNodesChange={onNodesChange} onEdgesChange={onEdgesChange}
        onConnect={onConnect} onNodeClick={onNodeClick} onPaneClick={onPaneClick} nodeTypes={nodeTypes} edgeTypes={edgeTypes}
        fitView fitViewOptions={{ padding: 0.2, maxZoom: 1.1 }} minZoom={0.05} maxZoom={2.5} defaultEdgeOptions={{ type: 'spider' }}
        proOptions={{ hideAttribution: true }} connectionLineStyle={{ stroke: 'var(--lp-accent)', strokeWidth: 1.5 }}
        connectionLineType="straight" snapToGrid snapGrid={[15, 15]}
        selectionOnDrag panOnDrag={[1, 2]}>
        {/* Grid colour comes from the stylesheet (--lp-grid); the prop only sets the pattern. */}
        <Background gap={24} size={1} variant="lines" />
      </ReactFlow>
      {nodes.length === 0 && (
        <div className="inv-canvas-empty">
          <SpiderWebIcon size={36} />
          <b>Țese pânza</b>
          <span>Caută o firmă sau un CUI, apoi apasă Deep Scan ca să descoperi toată rețeaua.</span>
        </div>
      )}
      {loadingCui && loadingCui !== 'expand' && (
        <div className="inv-canvas-pill">
          <Loader2 size={13} className="animate-spin" /> Se încarcă {displayCui(loadingCui)}...{throttled && ' Limita de cereri pe minut e atinsă, reiau în curând.'}
        </div>
      )}
      {loadingCui === 'expand' && throttled && (
        <div className="inv-canvas-pill" role="status">
          <Loader2 size={13} className="animate-spin" /> Limita de cereri pe minut e atinsă, reiau în curând.
        </div>
      )}
      {highlightedPath && (
        <div className={`inv-path-banner ${highlightedPath.steps >= 0 ? '' : 'none'}`}>
          <Route size={14} aria-hidden="true" />
          {highlightedPath.steps >= 0 ? (
            <span>
              <b>{highlightedPath.steps}</b> {highlightedPath.steps === 1 ? 'pas' : 'pași'} între <b>{highlightedPath.from}</b> și <b>{highlightedPath.to}</b>
            </span>
          ) : (
            <span>Nu există conexiune între <b>{highlightedPath.from}</b> și <b>{highlightedPath.to}</b></span>
          )}
          <button type="button" className="x" onClick={onDismissPath} aria-label="Închide drumul"><X size={14} /></button>
        </div>
      )}
      {nodes.length > 0 && (
        <>
          <div className="inv-legend-net"
            title="Trage pe fundal = selecție · Space + trage = mută graful · Scroll = zoom · Shift + click = drum scurt">
            <span><i className="co" />firmă</span>
            <span><i className="p" />persoană</span>
            <span><i className="sel" />selectat</span>
          </div>
          <div className="inv-zoom">
            <button type="button" className="inv-tool" aria-label="Mărește" title="Mărește" onClick={() => rf.zoomIn({ duration: 200 })}><Plus size={15} /></button>
            <button type="button" className="inv-tool" aria-label="Micșorează" title="Micșorează" onClick={() => rf.zoomOut({ duration: 200 })}><Minus size={15} /></button>
            <button type="button" className="inv-tool" aria-label="Încadrează" title="Încadrează tot graful" onClick={() => rf.fitView({ padding: 0.2, duration: 400 })}><Maximize2 size={14} /></button>
          </div>
        </>
      )}
    </div>
  )
}

// The top of the node panel, as in the approved mockup: kind, name, CUI or
// role, status, the node's link count and the two main actions.
function NodeSheetHead({ node, linkCount, onOpenCard, onExpand, expanding, capped, onDelete, onClose }) {
  const isCo = node.type === 'company'
  const d = node.data
  const count = d.connectedCompanies?.length || 0
  return (
    <div className="inv-fisa">
      <div className="top">
        <span className="inv-kicker">Fișa nodului · {isCo ? 'firmă' : 'persoană'}</span>
        <span className="acts">
          <button type="button" className="lp-icon-btn" onClick={onDelete} aria-label="Șterge nodul din graf" title="Șterge nodul din graf"><Trash2 size={14} /></button>
          <button type="button" className="lp-icon-btn" onClick={onClose} aria-label="Închide detaliile" title="Închide"><X size={15} /></button>
        </span>
      </div>
      <span className="nm">{shownName(d)}</span>
      {isCo ? (
        <>
          <span className="inv-hint">{displayCui(d.cui)}</span>
          <span className={`st ${statusClass(d.statusLabel, d.inactive || d.isInsolvent)}`}>{d.statusLabel || 'N/A'}</span>
        </>
      ) : (
        <span className="inv-hint">{shortRole(d.role) || 'persoană'}{count > 0 ? ` · ${count} ${count === 1 ? 'firmă' : 'firme'}` : ''}</span>
      )}
      <div className="row2"><span>Legături în pânză</span><b>{linkCount}</b></div>
      {/* An objector has no card of their own and is never followed further. */}
      {!d.hidden && (
        <div className="btns">
          {onOpenCard && (
            <button type="button" className="lp-btn inv-btn sm" onClick={() => onOpenCard(node)}>Deschide fișa →</button>
          )}
          <button type="button" className="lp-btn-outline inv-btn sm" onClick={onExpand} disabled={expanding}>
            {expanding ? <><Loader2 size={13} className="animate-spin" /> Se extinde...</> : isCo ? 'Extinde firma' : 'Extinde persoana'}
            {capped && <span className="ml-1.5 font-mono text-[8px] font-semibold tracking-[0.08em] border border-gold-soft text-gold rounded px-1 py-0.5">PRO</span>}
          </button>
        </div>
      )}
      {capped && (
        <span className="inv-hint">Planul gratuit arată {FREE_SCAN_LEVELS} niveluri de la punctul de pornire. Pro extinde pânza mai departe, fără limită.</span>
      )}
    </div>
  )
}

function RightPanelContent({ onOpenCard, selectedNode, selectedCompanyData, setSelectedNodeId, deleteNode, expandPerson, expandCompany, expandCapped, linkCount, addCompanyToGraph, loadingCui, setLoadingCui, riskAnalysis, analyzeRisk, loadingRisk, financials, loadFinancials, loadingFinancials, checkSanctions, checkingSanctions, sanctionsCache, viesCache, companyCache, allNodes, onFindPath, pathDropdownOpen, setPathDropdownOpen }) {
  const expand = async () => {
    if (expandCapped) { openAccountDialog('upgrade'); return }
    setLoadingCui('expand')
    try {
      if (selectedNode.type === 'company') await expandCompany(selectedNode.id)
      else await expandPerson(selectedNode.id)
    } finally { setLoadingCui(null) }
  }
  return (
    <>
      <NodeSheetHead node={selectedNode} linkCount={linkCount} onOpenCard={onOpenCard}
        onExpand={expand} expanding={loadingCui === 'expand'} capped={expandCapped}
        onDelete={() => deleteNode(selectedNode.id)} onClose={() => setSelectedNodeId(null)} />
      <ScrollArea className="flex-1 min-h-0 min-w-0 w-full">
        <div className="p-3 min-w-0">
          {selectedNode.type === 'company' && (
            <div className="space-y-3">
              <WatchButton cui={selectedNode.data.cui} name={selectedNode.data.name} />
              <Separator className="bg-[var(--hair)]" />
              <div className="space-y-2 text-[11px]">
                {(selectedCompanyData?.address || selectedNode.data.address) && <div className="flex gap-2"><MapPin size={12} className="text-slate-500 shrink-0 mt-0.5" /><span className="text-slate-400">{selectedCompanyData?.address || selectedNode.data.address}</span></div>}
                {selectedNode.data.legalForm && <div className="flex gap-2"><Briefcase size={12} className="text-slate-500 shrink-0 mt-0.5" /><span className="text-slate-400">{selectedNode.data.legalForm}</span></div>}
                {selectedNode.data.caenCode && <div className="flex gap-2"><Hash size={12} className="text-slate-500 shrink-0 mt-0.5" /><span className="text-slate-400">CAEN: {selectedNode.data.caenCode}</span></div>}
                {selectedNode.data.registrationDate && <div className="flex gap-2"><Calendar size={12} className="text-slate-500 shrink-0 mt-0.5" /><span className="text-slate-400">{selectedNode.data.registrationDate}</span></div>}
                {typeof selectedNode.data.vatRegistered === 'boolean' && <div className="flex gap-2"><Shield size={12} className="text-slate-500 shrink-0 mt-0.5" /><span className="text-slate-400">TVA: {selectedNode.data.vatRegistered ? 'Da' : 'Nu'}</span></div>}
              </div>
              <Separator className="bg-[var(--hair)]" />
              <div>
                <h4 className="text-[9.5px] font-mono font-medium text-slate-500 uppercase tracking-[0.15em] mb-2">
                  TVA intracomunitar
                  <span className="ml-1.5 font-mono text-[8px] font-semibold tracking-[0.08em] border border-gold-soft text-gold rounded px-1 py-0.5">PRO</span>
                </h4>
                <ViesBlock vies={viesCache?.[selectedNode.data.cui]} />
              </div>
              <HqSatelliteSection
                // Fresh instance per company, so one company's failed tile
                // cannot suppress the next company's panel.
                key={selectedNode.data.cui}
                cui={selectedNode.data.cui}
                lat={selectedCompanyData?.lat ?? selectedNode.data.lat}
                lng={selectedCompanyData?.lng ?? selectedNode.data.lng}
                geoPrecision={selectedCompanyData?.geoPrecision ?? selectedNode.data.geoPrecision}
                locality={selectedCompanyData?.locality || selectedNode.data.locality}
              />
              <Separator className="bg-[var(--hair)]" />
              <div>
                <h4 className="text-[9.5px] font-mono font-medium text-slate-500 uppercase tracking-[0.15em] mb-2">Administratori ({selectedNode.data.administrators?.length || 0})</h4>
                <div className="space-y-1">
                  {selectedNode.data.administrators?.map((a, i) => (
                    <div key={i} className="flex items-center gap-2 p-1.5 rounded bg-slate-900/40 text-[10px] cursor-pointer hover:bg-slate-800/40" onClick={() => setSelectedNodeId(personNodeId(allNodes || [], a, selectedNode.data.cui))}>
                      <User size={11} className="shrink-0 opacity-60" />
                      <div className="flex-1 min-w-0"><div className="text-slate-300 line-clamp-2 leading-tight" title={a.locked ? LOCKED_HINT : undefined}>{shownName(a)}{a.locked && <Lock size={9} className="ml-1 inline-block opacity-70" aria-label={LOCKED_HINT} />}</div><div className="text-slate-500 capitalize">{a.role}</div></div>
                      <ChevronRight size={10} className="text-slate-600" />
                    </div>
                  ))}
                </div>
              </div>
              <Separator className="bg-[var(--hair)]" />
              {allNodes?.length > 1 && (
                <Popover open={pathDropdownOpen} onOpenChange={setPathDropdownOpen}>
                  <PopoverTrigger asChild>
                    <Button size="sm" variant="outline" className="w-full h-8 text-xs border-slate-700 hover-border-gold text-gold">
                      <Route size={12} className="mr-1.5" /> Gaseste drum catre...
                    </Button>
                  </PopoverTrigger>
                  <PopoverContent className="w-64 p-0 bg-[var(--bg-panel)] border-slate-700" align="start">
                    <Command className="bg-transparent">
                      <CommandInput placeholder="Cauta nod..." className="text-xs h-9" />
                      <CommandList className="max-h-48">
                        <CommandEmpty className="text-xs text-slate-500 py-3 text-center">Niciun nod gasit</CommandEmpty>
                        <CommandGroup>
                          {allNodes.filter(n => n.id !== selectedNode.id).map(n => (
                            <CommandItem key={n.id} value={shownName(n.data)} className="text-xs cursor-pointer" onSelect={() => { onFindPath(selectedNode.id, n.id); setPathDropdownOpen(false) }}>
                              {n.type === 'company' ? <Building2 size={11} className="mr-2 shrink-0 opacity-70" /> : <User size={11} className="mr-2 shrink-0 opacity-70" />}
                              <span className="truncate">{shownName(n.data)}</span>
                            </CommandItem>
                          ))}
                        </CommandGroup>
                      </CommandList>
                    </Command>
                  </PopoverContent>
                </Popover>
              )}
              <Separator className="bg-[var(--hair)]" />
              <RiskBlock cui={selectedNode.data.cui} riskAnalysis={riskAnalysis} loadingRisk={loadingRisk} onRun={() => analyzeRisk(selectedNode.data.cui)} />
              <Separator className="bg-[var(--hair)]" />
              <Button size="sm" variant="outline" className="w-full h-8 text-xs border-slate-700 hover-border-gold"
                onClick={() => loadFinancials(selectedNode.data.cui)} disabled={loadingFinancials}>
                {loadingFinancials ? <><Loader2 size={12} className="mr-1.5 animate-spin" /> Se incarca...</> : <><BarChart3 size={12} className="mr-1.5" /> Date financiare</>}
              </Button>
              {financials !== null && financials.length === 0 && (
                <div className="p-3 rounded-lg bg-slate-900/40 border border-slate-800/40 text-center">
                  <p className="text-[10px] text-slate-500">Nu sunt disponibile date financiare pentru aceasta firma</p>
                </div>
              )}
              {financials === false && (
                <div className="p-3 rounded-lg bg-slate-900/40 border border-slate-800/40 text-center">
                  <p className="text-[10px] text-slate-500">Datele financiare nu pot fi citite acum. Incearca din nou peste un minut.</p>
                </div>
              )}
              {financials && financials.length > 0 && (
                <div className="space-y-3">
                  <h4 className="text-[9.5px] font-mono font-medium text-slate-500 uppercase tracking-[0.15em]">Evolutie financiara</h4>
                  <div className="bg-slate-900/40 rounded-lg p-3 min-h-[200px]">
                    <ResponsiveContainer width="100%" height={180}>
                      <BarChart data={financials} margin={{ top: 10, right: 10, left: -10, bottom: 5 }}>
                        <CartesianGrid strokeDasharray="3 3" stroke="#1e293b" />
                        <XAxis dataKey="year" tick={{ fontSize: 10, fill: '#64748b' }} />
                        <YAxis tick={{ fontSize: 10, fill: '#64748b' }} tickFormatter={formatNumber} width={45} />
                        <RechartsTooltip contentStyle={{ background: 'var(--bg-panel)', border: '1px solid var(--border-panel)', borderRadius: 8, fontSize: 11, padding: '8px', color: 'var(--text-primary)' }} formatter={(v) => [formatCurrency(v)]} />
                        <Bar dataKey="revenue" name="Cifra de afaceri" fill={ACCENT} radius={[4, 4, 0, 0]} />
                        <Bar dataKey="profit" name="Profit" fill="#3b82f6" radius={[4, 4, 0, 0]} />
                      </BarChart>
                    </ResponsiveContainer>
                  </div>
                  <div className="space-y-1">
                    {financials.map(y => (
                      <div key={y.year} className="flex items-center justify-between p-2 rounded bg-slate-900/30 text-[10px]">
                        <span className="text-slate-400 font-mono font-semibold w-12">{y.year}</span>
                        <div className="flex items-center gap-4 text-right">
                          <div className="flex flex-col"><span className="text-gold font-semibold">{formatNumber(y.revenue)}</span><span className="text-slate-600 text-[8px]">Venituri</span></div>
                          <div className="flex flex-col"><span className={y.profit > 0 ? 'text-blue-400 font-semibold' : 'text-orange-400 font-semibold'}>{y.profit > 0 ? '+' : ''}{formatNumber(y.profit || -(y.loss || 0))}</span><span className="text-slate-600 text-[8px]">Profit</span></div>
                          <div className="flex flex-col"><span className="text-slate-400 font-semibold">{y.employees}</span><span className="text-slate-600 text-[8px]">Ang.</span></div>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
          {selectedNode.type === 'person' && (
            <div className="space-y-3">
              {sanctionsCache[selectedNode.data.name]?.found && (
                <Badge variant="outline" className="text-[9px] h-5 border-orange-500/50 text-orange-400 animate-pulse">🚨 SANCȚIUNI</Badge>
              )}
              <div className="p-1.5 rounded bg-slate-900/30 border border-slate-800/30">
                <p className="text-[8px] text-slate-600 leading-relaxed">
                  Date publice din Registrul Comerțului (ONRC). Baza legală: interes legitim (Art. 6.1.f GDPR).
                </p>
              </div>
              <Separator className="bg-[var(--hair)]" />
              {allNodes?.length > 1 && (
                <Popover open={pathDropdownOpen} onOpenChange={setPathDropdownOpen}>
                  <PopoverTrigger asChild>
                    <Button size="sm" variant="outline" className="w-full h-8 text-xs border-slate-700 hover-border-gold text-gold">
                      <Route size={12} className="mr-1.5" /> Gaseste drum catre...
                    </Button>
                  </PopoverTrigger>
                  <PopoverContent className="w-64 p-0 bg-[var(--bg-panel)] border-slate-700" align="start">
                    <Command className="bg-transparent">
                      <CommandInput placeholder="Cauta nod..." className="text-xs h-9" />
                      <CommandList className="max-h-48">
                        <CommandEmpty className="text-xs text-slate-500 py-3 text-center">Niciun nod gasit</CommandEmpty>
                        <CommandGroup>
                          {allNodes.filter(n => n.id !== selectedNode.id).map(n => (
                            <CommandItem key={n.id} value={shownName(n.data)} className="text-xs cursor-pointer" onSelect={() => { onFindPath(selectedNode.id, n.id); setPathDropdownOpen(false) }}>
                              {n.type === 'company' ? <Building2 size={11} className="mr-2 shrink-0 opacity-70" /> : <User size={11} className="mr-2 shrink-0 opacity-70" />}
                              <span className="truncate">{shownName(n.data)}</span>
                            </CommandItem>
                          ))}
                        </CommandGroup>
                      </CommandList>
                    </Command>
                  </PopoverContent>
                </Popover>
              )}
              <Separator className="bg-[var(--hair)]" />
              {/* Initials name nobody, so there is nothing to screen. */}
              {!selectedNode.data.hidden && !selectedNode.data.locked && (
                <Button size="sm" variant="outline" className="w-full h-8 text-xs border-slate-700 hover-border-gold"
                  onClick={() => checkSanctions(selectedNode.data.name, 'person')} disabled={checkingSanctions}>
                  {checkingSanctions ? <><Loader2 size={12} className="mr-1.5 animate-spin" /> Verificare...</> : <>🌍 Verifică sancțiuni (UE, ONU, SUA)</>}
                </Button>
              )}
              {sanctionsCache[selectedNode.data.name]?.found && (
                <div className="p-2 rounded-lg bg-orange-500/10 border border-orange-500/30">
                  <div className="flex items-center gap-2 mb-2">
                    <AlertTriangle size={14} className="text-orange-400" />
                    <span className="text-[11px] font-semibold text-orange-400">{sanctionsCache[selectedNode.data.name].count} rezultate găsite</span>
                  </div>
                  {sanctionsCache[selectedNode.data.name].results.map((r, i) => (
                    <div key={i} className="mt-2 p-2 rounded bg-slate-900/40 text-[10px]">
                      <div className="font-semibold text-slate-200 mb-1">{r.name}</div>
                      <div className="text-slate-500 mb-1">{r.schema}</div>
                      {r.topics.length > 0 && <div className="flex flex-wrap gap-1">{r.topics.slice(0, 3).map((t, ti) => <span key={ti} className="px-1.5 py-0.5 rounded bg-red-500/15 text-red-400 text-[8px]">{t}</span>)}</div>}
                    </div>
                  ))}
                </div>
              )}
              {sanctionsCache[selectedNode.data.name]?.error && (
                <div className="p-2 rounded-lg bg-amber-500/10 border border-amber-500/30 text-center">
                  <span className="text-[10px] text-amber-400">Verificarea nu a putut fi făcută acum. Încearcă din nou.</span>
                </div>
              )}
              {sanctionsCache[selectedNode.data.name]?.checked && !sanctionsCache[selectedNode.data.name]?.error && !sanctionsCache[selectedNode.data.name]?.found && (
                <div className="p-2 rounded-lg bg-emerald-500/10 border border-emerald-500/30 text-center">
                  <span className="text-[10px] text-emerald-400">✓ Numele nu apare pe listele de sancțiuni UE, ONU și SUA (OFAC)</span>
                </div>
              )}
              {(selectedNode.data.connectedCompanies?.length || 0) >= 3 && (
                <div className="p-2 rounded-lg bg-blue-500/5 border border-blue-500/20 text-[10px] text-blue-400">
                  <Users size={12} className="inline mr-1 mb-0.5" />
                  Persoană cu conexiuni multiple — apare în {selectedNode.data.connectedCompanies?.length} firme
                </div>
              )}
              <div>
                <h4 className="text-[9.5px] font-mono font-medium text-slate-500 uppercase tracking-[0.15em] mb-2">Firme asociate ({selectedNode.data.connectedCompanies?.length || 0})</h4>
                <div className="space-y-1">
                  {selectedNode.data.connectedCompanies?.map((c, i) => (
                    <div key={i} className="flex items-center gap-2 p-1.5 rounded bg-slate-900/40 text-[10px] cursor-pointer hover:bg-slate-800/40" onClick={() => setSelectedNodeId(`company-${c.cui}`)}>
                      <Building2 size={11} className="shrink-0 opacity-60" />
                      <div className="flex-1 min-w-0"><div className="text-slate-300 line-clamp-2 leading-tight">{c.name}</div><div className="text-slate-500 font-mono">{displayCui(c.cui)}</div></div>
                      <ChevronRight size={11} className="text-slate-600" />
                    </div>
                  ))}
                </div>
              </div>
              <Separator className="bg-[var(--hair)]" />
              <AdminProfitBlock companies={selectedNode.data.connectedCompanies} />
            </div>
          )}
        </div>
      </ScrollArea>
    </>
  )
}

// One box for firms and people: both lookups run in parallel. The company
// list also surfaces the PFAs/II/IFs attached to each person. Each person
// stays separate (no grouping); `minSimilarity` is the word-overlap ratio a
// person's name needs against the query. `newWait` makes a waiter
// (lib/past-limit.js) for each read; by default a 429 is not waited out.
// A read with no answer (the limit, a server error, a dropped connection) is
// reported as failed, so it never shows as "nobody found". A Pro refusal is
// an answer, not a failure.
async function lookupPeople(q, minSimilarity, newWait = () => async () => false) {
  const read = async (url) => {
    try {
      const res = await pastLimit(() => anafFetch(url), newWait())
      const json = await res.json().catch(() => null)
      return { json: json || { success: false }, failed: !json || res.status === 429 || res.status >= 500 }
    } catch {
      return { json: { success: false }, failed: true }
    }
  }
  const [people, firms] = await Promise.all([
    read(`/api/anaf/search/people?q=${encodeURIComponent(q)}&limit=30`),
    read(`/api/anaf/search?q=${encodeURIComponent(q)}&limit=30`),
  ])
  const data = people.json
  const compData = firms.json
  const companies = compData?.success && Array.isArray(compData.data) ? compData.data : []
  const pfaCandidates = companies.filter(c => isPfaLikeByName(c.name))
  let persons = []
  if (data?.success && data.data) {
    const qWords = new Set(normalizeNameWords(q))
    persons = data.data
      .filter(p => {
        const pWords = new Set(normalizeNameWords(p.name))
        const inter = [...qWords].filter(w => pWords.has(w)).length
        const union = new Set([...qWords, ...pWords]).size
        return union > 0 && inter / union >= minSimilarity
      })
      .map(p => ({
        name: p.name,
        personKey: p.personKey || null,
        dated: !!p.dated,
        birthPlace: p.birthPlace || null,
        companies: (p.companies || []).filter((c, i, arr) => arr.findIndex(x => x.companyCui === c.companyCui) === i)
      }))
    // A PFA is linked to a person by name only: the register gives no CNP or
    // birthplace for its holder. So a PFA is never counted among a person's
    // firms. Only one whose holder name is exactly the person's name is listed
    // beside them, as a possible match (found 2026-10-08: a search for "Ion Popescu"
    // got the PFAs of Ion-Andrei, Mihai-Ion and a namesake from another town).
    for (const person of persons) {
      const key = pfaHolderKey(person.name)
      person.sameNamePfas = key
        ? pfaCandidates
          .filter(pfa => pfaHolderKey(pfa.name) === key)
          .filter(pfa => !person.companies.some(x => String(x.companyCui) === String(pfa.cui)))
          .map(pfa => ({ companyCui: pfa.cui, companyName: pfa.name, statusLabel: pfa.statusLabel || null, role: 'Titular' }))
        : []
    }
  }
  // Without Pro the person half is refused, not empty (name-lock.js).
  return { persons, companies, pfaCandidates, peopleLocked: data?.code === 'pro_required', peopleFailed: people.failed, firmsFailed: firms.failed }
}

function InvestigationBoard() {
  const isPro = useProStatus()
  const flags = useFeatureFlags()
  const policy = useMemo(() => scanPolicy({ isPro, unlimited: flags['deep-scan-unlimited'] === true }), [isPro, flags])
  const policyRef = useRef(policy)
  policyRef.current = policy
  const [highlightedPath, setHighlightedPath] = useState(null)
  const [heatMode, setHeatMode] = useState(true)
  const [pathDropdownOpen, setPathDropdownOpen] = useState(false)
  // Same theme approach as the landing: auto by local hour, or an explicit
  // pick shared through pj-landing-theme. The platform attribute
  // html[data-theme] is mirrored because the graph nodes and Radix portals
  // render outside .lp and read only that.
  const rootRef = useRef(null)
  const [portalEl, setPortalEl] = useState(null)
  const [themeMode, changeTheme] = useSiteTheme(rootRef)

  const [nodes, setNodes, onNodesChange] = useNodesState([])
  const [edges, setEdges, onEdgesChange] = useEdgesState([])
  const [selectedNodeId, setSelectedNodeId] = useState(null)
  const [searchQuery, setSearchQuery] = useState('')
  const [searchResults, setSearchResults] = useState([])
  const [personResults, setPersonResults] = useState([])
  const [peopleLocked, setPeopleLocked] = useState(false)
  const [isSearching, setIsSearching] = useState(false)
  const [searchThrottled, setSearchThrottled] = useState(false)
  const [searchFailed, setSearchFailed] = useState(false)
  const [hasSearched, setHasSearched] = useState(false)
  const [expandingPerson, setExpandingPerson] = useState(null)
  const [activeOnly, setActiveOnlyState] = useState(false)
  const activeOnlyRef = useRef(false)
  useEffect(() => {
    try {
      const on = window.localStorage.getItem(ACTIVE_ONLY_KEY) === '1'
      setActiveOnlyState(on)
      activeOnlyRef.current = on
    } catch {}
  }, [])
  const setActiveOnly = useCallback((on) => {
    setActiveOnlyState(on)
    activeOnlyRef.current = on
    try { window.localStorage.setItem(ACTIVE_ONLY_KEY, on ? '1' : '0') } catch {}
  }, [])
  // Representatives and liquidators stay off the canvas and are not followed.
  // A ref as well as state: the scan loop reads it long after it started.
  const [skipProxies, setSkipProxiesState] = useState(false)
  const skipProxiesRef = useRef(false)
  useEffect(() => {
    try {
      const on = window.localStorage.getItem(SKIP_PROXIES_KEY) === '1'
      setSkipProxiesState(on)
      skipProxiesRef.current = on
    } catch {}
  }, [])
  const setSkipProxies = useCallback((on) => {
    setSkipProxiesState(on)
    skipProxiesRef.current = on
    try { window.localStorage.setItem(SKIP_PROXIES_KEY, on ? '1' : '0') } catch {}
  }, [])
  const [loadingCui, setLoadingCui] = useState(null)
  const [companyCache, setCompanyCache] = useState({})
  const [financials, setFinancials] = useState(null)
  const [loadingFinancials, setLoadingFinancials] = useState(false)
  const [riskAnalysis, setRiskAnalysis] = useState(null)
  const [loadingRisk, setLoadingRisk] = useState(null)
  const [isScanning, setIsScanning] = useState(false)
  const [scanLog, setScanLog] = useState([])
  const [scanProgress, setScanProgress] = useState(null)
  const [showScanPanel, setShowScanPanel] = useState(false)
  const [scanSummary, setScanSummary] = useState(null)
  const [scanPaused, setScanPaused] = useState(false)
  const [throttled, setThrottled] = useState(false)
  const [personNote, setPersonNote] = useState(null)
  const resumeScanRef = useRef(null)
  const scanAbortRef = useRef(false)
  const searchCacheRef = useRef({})
  const peopleCacheRef = useRef({})
  const batchCacheRef = useRef({})
  const expandedPersonsRef = useRef(new Set())
  const [sanctionsCache, setSanctionsCache] = useState({})
  const [checkingSanctions, setCheckingSanctions] = useState(false)
  const [viesCache, setViesCache] = useState({})
  const viesRequestedRef = useRef(new Set())
  const [scanMode, setScanMode] = useState('manual') // 'auto' | 'manual'
  const scanQueueRef = useRef([])
  const scanStateRef = useRef({ scannedPersons: new Set(), knownCuis: new Set(), totalFound: 0, currentDepth: 0 })
  const [manualScanActive, setManualScanActive] = useState(false)
  const [manualStepBusy, setManualStepBusy] = useState(false)
  const [gateOpen, setGateOpen] = useState(false)
  const pendingGateCuiRef = useRef(null)
  const [showFeedback, setShowFeedback] = useState(false)
  const [fbType, setFbType] = useState('idee')
  const [fbTitle, setFbTitle] = useState('')
  const [fbDesc, setFbDesc] = useState('')
  const [fbEmail, setFbEmail] = useState('')
  const [fbStatus, setFbStatus] = useState(null)
  const [fbMessage, setFbMessage] = useState('')
  const { user: accountUser } = useAccount()
  useEffect(() => { if (accountUser?.email) setFbEmail(accountUser.email) }, [accountUser?.email])
  const [isMobile, setIsMobile] = useState(false)
  const reactFlow = useReactFlow()
  const fileInputRef = useRef(null)
  const nodesRef = useRef(nodes)
  nodesRef.current = nodes
  const edgesRef = useRef(edges)
  edgesRef.current = edges

  // The refs above catch up only when React renders. A scan step fed from the
  // batch cache adds every firm without one network wait, so a read right
  // after it sees the graph from before them (the 23 AMV SOLAR firms were
  // found, then wiped by the end-of-scan layout). Resolves once a render that
  // includes every update queued before the call has committed.
  const commitWaitersRef = useRef([])
  const commitTickRef = useRef(0)
  const [commitTick, setCommitTick] = useState(0)
  useEffect(() => {
    commitWaitersRef.current = commitWaitersRef.current.filter(w => {
      if (w.tick > commitTick) return true
      w.resolve()
      return false
    })
  }, [commitTick])
  const waitForCommit = useCallback(() => new Promise(resolve => {
    const tick = ++commitTickRef.current
    commitWaitersRef.current.push({ tick, resolve })
    setCommitTick(tick)
  }), [])

  const selectedNode = useMemo(() => nodes.find(n => n.id === selectedNodeId) || null, [nodes, selectedNodeId])
  const selectedCompanyData = selectedNode?.type === 'company' ? companyCache[selectedNode.data.cui] : null

  useEffect(() => {
    try {
      const saved = localStorage.getItem('paianjen-autosave')
      if (saved) {
        let { nodes: sn, edges: se, cache } = JSON.parse(saved)
        if (sn?.length > 0) {
          // Migrate old name-only person nodes (different name order → same
          // normalized ID). Keyed nodes are separate people and stay as saved.
          const personMap = new Map()
          const idRemap = new Map()
          const migratedNodes = []
          for (const n of sn) {
            if (n.type !== 'person' || n.data?.personKey || n.data?.hidden) { migratedNodes.push(n); continue }
            const normalizedId = getPersonId(n.data.name)
            if (n.id !== normalizedId) idRemap.set(n.id, normalizedId)
            if (personMap.has(normalizedId)) {
              // Merge connectedCompanies into existing node
              const existing = personMap.get(normalizedId)
              const existingCuis = new Set((existing.data.connectedCompanies || []).map(c => c.cui))
              for (const c of (n.data.connectedCompanies || [])) {
                if (!existingCuis.has(c.cui)) existing.data.connectedCompanies.push(c)
              }
            } else {
              const migrated = { ...n, id: normalizedId, data: { ...n.data, connectedCompanies: [...(n.data.connectedCompanies || [])] } }
              personMap.set(normalizedId, migrated)
              migratedNodes.push(migrated)
            }
          }
          // Remap edges to point to normalized IDs and deduplicate
          const edgeSet = new Set()
          se = (se || []).map(e => ({
            ...e,
            source: idRemap.get(e.source) || e.source,
            target: idRemap.get(e.target) || e.target,
            id: `${idRemap.get(e.source) || e.source}->${idRemap.get(e.target) || e.target}`
          })).filter(e => {
            if (edgeSet.has(e.id)) return false
            edgeSet.add(e.id)
            return true
          })
          setNodes(backfillLevels(migratedNodes, se)); setEdges(se); if (cache) setCompanyCache(cache)
        }
      }
    } catch {}
  }, [])

  useEffect(() => {
    const check = () => setIsMobile(window.innerWidth <= MOBILE_MAX)
    check()
    window.addEventListener('resize', check)
    return () => window.removeEventListener('resize', check)
  }, [])

  const autosaveTimerRef = useRef(null)
  useEffect(() => {
    if (nodes.length > 0) {
      clearTimeout(autosaveTimerRef.current)
      autosaveTimerRef.current = setTimeout(() => {
        localStorage.setItem('paianjen-autosave', JSON.stringify({ nodes, edges, cache: companyCache }))
      }, 2000)
    }
    return () => clearTimeout(autosaveTimerRef.current)
  }, [nodes, edges, companyCache])

  // Debounced auto-layout: only during active scanning, not manual additions
  const layoutTimerRef = useRef(null)
  const prevNodeCountRef = useRef(0)
  useEffect(() => {
    if (nodes.length <= 1 || nodes.length === prevNodeCountRef.current) return
    if (!isScanning) {
      // Only auto-layout in auto scan mode
      prevNodeCountRef.current = nodes.length
      return
    }
    clearTimeout(layoutTimerRef.current)
    layoutTimerRef.current = setTimeout(() => {
      prevNodeCountRef.current = nodes.length
      const layouted = getLayoutedElements(nodes, edges)
      setNodes(layouted.nodes)
      setEdges(layouted.edges)
      setTimeout(() => { try { reactFlow.fitView({ padding: 0.2, duration: 600 }) } catch {} }, 100)
    }, 1500)
    return () => clearTimeout(layoutTimerRef.current)
  }, [nodes.length, edges.length, isScanning, manualScanActive])

  // Every firm reaches the board through here, so the plan's reach is held
  // here too: a button only decides whether to ask for Pro first. `hint` is
  // the level of the person the firm was reached from, plus one. Returns
  // false when the firm would sit past the plan's last level.
  const addCompanyFromData = useCallback((company, sourcePos = null, hint) => {
    const cui = company.cui
    // A person who objected sits on the board as initials for every viewer
    // (owner, 2026-11-02), each one a node of this firm only. An answer from
    // before the API sent initials keeps them off the board.
    let admins = (company.administrators || [])
      .filter(a => (a.hidden ? !!a.initials : traceablePerson(a)))
      .map((a, i) => (a.hidden ? { ...a, nodeId: hiddenPersonId(cui, i) } : a))
    // PFA/II/IF entities have no listed admins — synthesize the titular person
    // so the node gets linked to their owner in the graph.
    if (admins.length === 0 && isPfaLike(company)) {
      const ownerName = extractPfaOwnerName(company)
      // The holder is known only by name, so they are this PFA's own node,
      // never merged with a namesake.
      if (ownerName) {
        admins = [{ name: ownerName, role: 'Titular', personKey: `pfa-${cui}` }]
      }
    }
    const pidOf = new Map(admins.map(a => [a, personNodeId(nodesRef.current, a, cui)]))
    const drawn = skipProxiesRef.current ? admins.filter(a => !isProxyRole(a.role)) : admins
    const onBoard = drawn.map(a => nodesRef.current.find(n => n.id === pidOf.get(a))).filter(Boolean)
    const level = firmLevel(hint, onBoard.map(levelOf))
    if (!nodesRef.current.find(n => n.id === `company-${cui}`) && !withinReach(policyRef.current, level)) return false
    setCompanyCache(prev => ({ ...prev, [cui]: company }))

    let cx, cy
    if (sourcePos) {
      cx = sourcePos.x + 350 + (Math.random() - 0.5) * 200
      cy = sourcePos.y + (Math.random() - 0.5) * 300
    } else {
      const cc = nodesRef.current.filter(n => n.type === 'company').length
      cx = 300 + (cc % 4) * 450
      cy = 200 + Math.floor(cc / 4) * 450
    }

    setNodes(prev => {
      if (prev.find(n => n.id === `company-${cui}`)) return prev
      const cNode = {
        id: `company-${cui}`, type: 'company', position: { x: cx, y: cy },
        data: { cui: company.cui, name: company.name, statusLabel: company.onrcStatusLabel || 'N/A',
          legalForm: company.legalForm, caenCode: company.caenCode, address: company.address,
          county: company.county, locality: company.locality,
          lat: company.lat, lng: company.lng, geoPrecision: company.geoPrecision,
          registrationDate: company.registrationDate, vatRegistered: company.vatRegistered,
          inactive: company.inactive, isInsolvent: false, administrators: admins, level }
      }
      const np = []
      drawn.forEach((a, i) => {
        const pid = pidOf.get(a)
        if (!prev.find(n => n.id === pid) && !np.find(n => n.id === pid)) {
          const off = ringOffset(i, drawn.length)
          np.push({ id: pid, type: 'person', position: { x: cx + off.x, y: cy + off.y },
            data: { name: a.name, role: a.role, ...personFields(a), ...(a.hidden && { initials: a.initials, hidden: true }),
              ...(a.locked && { initials: a.initials, locked: true, anchorCui: cui }),
              connectedCompanies: [{ cui: company.cui, name: company.name }], level } })
        }
      })
      const upd = prev.map(n => {
        if (n.type === 'person') {
          const m = drawn.find(a => pidOf.get(a) === n.id)
          if (m) {
            const updates = {}
            if (m.personKey && !n.data.personKey) Object.assign(updates, personFields(m))
            // Bought Pro after the board was drawn: the next answer names them.
            if (n.data.locked && m.name) Object.assign(updates, { name: m.name, locked: false, ...personFields(m) })
            if (!n.data.role && m.role) updates.role = m.role
            const closer = Math.min(levelOf(n), level)
            if (closer !== n.data.level) updates.level = closer
            if (!n.data.connectedCompanies?.find(c => c.cui === company.cui)) {
              updates.connectedCompanies = [...(n.data.connectedCompanies || []), { cui: company.cui, name: company.name }]
            }
            if (Object.keys(updates).length > 0) {
              return { ...n, data: { ...n.data, ...updates } }
            }
          }
        }
        return n
      })
      return [...upd, cNode, ...np]
    })

    setEdges(prev => {
      const ne = []
      drawn.forEach(a => {
        const pid = pidOf.get(a)
        const eid = `${pid}->company-${cui}`
        if (!prev.find(e => e.id === eid) && !ne.find(e => e.id === eid)) {
          ne.push(makeEdge(pid, `company-${cui}`, capitalizeRole(a.role)))
        }
      })
      return [...prev, ...ne]
    })
    return true
  }, [setNodes, setEdges])

  const addCompanyToGraph = useCallback(async (cui, sourcePersonId = null) => {
    if (nodesRef.current.find(n => n.id === `company-${cui}`)) { setSelectedNodeId(`company-${cui}`); return }
    if (!gateUnlocked()) {
      const views = gateViews()
      if (!views.includes(String(cui)) && views.length >= FREE_COMPANY_VIEWS) {
        pendingGateCuiRef.current = { cui, sourcePersonId }
        setGateOpen(true)
        return
      }
    }
    setLoadingCui(cui)
    try {
      const res = await fetchPastLimit(`/api/anaf/company/${cui}`, undefined, waitOutLimit(setThrottled))
      const result = await res.json().catch(() => null)
      if (!result?.success) {
        // A 404 is a firm the register does not have; anything else got no answer.
        if (res.status !== 404) {
          setPersonNote(`Firma ${displayCui(cui)} nu a putut fi încărcată acum. Încearcă din nou peste un minut.`)
          setTimeout(() => setPersonNote(null), 8000)
        }
        return
      }
      recordGateView(cui)
      track({
        type: 'company_view', cui, name: result.data.name,
        county: result.data.county, locality: result.data.locality, caen: result.data.caenCode,
      })
      const src = sourcePersonId ? nodesRef.current.find(n => n.id === sourcePersonId) : null
      if (!addCompanyFromData(result.data, src?.position || null, src ? levelOf(src) + 1 : undefined)) {
        openAccountDialog('upgrade')
        return
      }
      setSelectedNodeId(`company-${cui}`)
      setTimeout(() => { try { reactFlow.fitView({ padding: 0.3, duration: 800 }) } catch {} }, 200)
    } catch (e) {
      console.error(e)
      setPersonNote(`Firma ${displayCui(cui)} nu a putut fi încărcată acum. Încearcă din nou peste un minut.`)
      setTimeout(() => setPersonNote(null), 8000)
    }
    finally { setLoadingCui(null) }
  }, [addCompanyFromData, reactFlow])

  const searchReqRef = useRef(0)
  const runSearch = useCallback(async (raw) => {
    const q = (raw || '').trim()
    if (!q) return
    const id = ++searchReqRef.current
    const live = () => id === searchReqRef.current
    setIsSearching(true)
    setHasSearched(true)
    track({ type: 'search', q, mode: 'all' })
    setSearchResults([])
    setPersonResults([])
    setPeopleLocked(false)
    setSearchThrottled(false)
    setSearchFailed(false)
    const newWait = () => sleepWait({ before: () => { if (!live()) return false; setSearchThrottled(true); return true } })
    try {
      const { persons, companies, peopleLocked: locked, peopleFailed, firmsFailed } = await lookupPeople(q, 0.5, newWait)
      if (!live()) return
      setPersonResults(persons)
      setPeopleLocked(locked)
      setSearchResults(companies.slice(0, 20))
      setSearchFailed(peopleFailed || firmsFailed)
    } catch { if (live()) { setSearchResults([]); setPersonResults([]); setSearchFailed(true) } }
    finally { if (live()) { setIsSearching(false); setSearchThrottled(false) } }
  }, [])

  // A person's card shows all their firms. For someone already on the board
  // that is an expansion, held to their level; for anyone else it starts a new
  // investigation, unless one of their firms shares a person with the board:
  // then they sit past that person, so a card cannot restart the count.
  const addPersonToGraph = useCallback(async (personData) => {
    const fullName = (personData.name || '').trim()
    if (!fullName) return 0
    const pid = personNodeId(nodesRef.current, personData)
    const existing = nodesRef.current.find(n => n.id === pid)
    if (existing && !canExpand(policyRef.current, levelOf(existing))) {
      setSelectedNodeId(pid)
      openAccountDialog('upgrade')
      return 0
    }
    setExpandingPerson(personData.name)
    setPersonNote(null)

    let nearest = existing ? levelOf(existing) : Infinity
    const fetched = []
    let unread = 0
    for (const comp of personData.companies) {
      const cui = comp.companyCui
      const onBoard = nodesRef.current.find(n => n.id === `company-${cui}`)
      if (onBoard) { nearest = Math.min(nearest, levelOf(onBoard)); continue }
      try {
        const compRes = await fetchPastLimit(`/api/anaf/company/${cui}`, undefined, waitOutLimit(setThrottled))
        const compResult = await compRes.json()
        if (compResult.success && compResult.data) fetched.push({ comp, company: compResult.data })
        else if (compRes.status !== 404) unread++
      } catch (err) {
        console.error(`Error fetching company ${cui}:`, err)
        unread++
      }
      await new Promise(r => setTimeout(r, 400))
    }
    for (const { company } of fetched) {
      const shared = (company.administrators || [])
        .filter(a => traceablePerson(a) && !(skipProxiesRef.current && isProxyRole(a.role)))
        .map(a => nodesRef.current.find(n => n.id === personNodeId(nodesRef.current, a, company.cui)))
        .filter(n => n && n.id !== pid)
      if (shared.length) nearest = Math.min(nearest, firmLevel(undefined, shared.map(levelOf)))
    }
    // A firm that did not load may be the one tying this person to the
    // board, so under a plan with a reach they do not start a web at 0.
    if (!Number.isFinite(nearest) && unread > 0 && policyRef.current.fromSeed && Number.isFinite(policyRef.current.maxLevel)) {
      setExpandingPerson(null)
      setPersonNote(`Nu s-au putut încărca toate firmele lui ${fullName}. Încearcă din nou peste un minut.`)
      setTimeout(() => setPersonNote(null), 8000)
      return 0
    }
    const level = Number.isFinite(nearest) ? nearest : 0
    if (!withinReach(policyRef.current, level)) {
      setExpandingPerson(null)
      openAccountDialog('upgrade')
      return 0
    }

    setNodes(prev => {
      const at = prev.find(n => n.id === pid)
      if (at) return levelOf(at) > level ? prev.map(n => (n.id === pid ? { ...n, data: { ...n.data, level } } : n)) : prev
      const cc = prev.filter(n => n.type === 'company').length
      return [...prev, {
        id: pid, type: 'person',
        position: { x: 300 + (cc % 4) * 450, y: 200 + Math.floor(cc / 4) * 450 },
        data: { name: fullName, role: '', ...personFields(personData), connectedCompanies: [], level }
      }]
    })
    await waitForCommit()

    let added = 0
    let refused = 0
    for (const { comp, company } of fetched) {
      const cui = comp.companyCui
      const personNode = nodesRef.current.find(n => n.id === pid)
      if (!addCompanyFromData(company, personNode?.position || null, Number.isFinite(nearest) ? level + 1 : 0)) { refused++; continue }
      // Ensure edge exists between source person and company (ANAF links them even if not in current admin list)
      const companyNodeId = `company-${cui}`
      const edgeId = `${pid}->${companyNodeId}`
      setEdges(prev => {
        if (prev.find(e => e.id === edgeId)) return prev
        return [...prev, makeEdge(pid, companyNodeId, capitalizeRole(comp.role || 'asociat'))]
      })
      // Update person's connectedCompanies
      setNodes(prev => prev.map(n => {
        if (n.id === pid && !n.data.connectedCompanies?.find(c => c.cui === cui)) {
          return { ...n, data: { ...n.data, connectedCompanies: [...(n.data.connectedCompanies || []), { cui, name: company.name }] } }
        }
        return n
      }))
      added++
      await waitForCommit()
    }

    setExpandingPerson(null)
    setSelectedNodeId(pid)
    setTimeout(() => { try { reactFlow.fitView({ padding: 0.3, duration: 800 }) } catch {} }, 300)
    if (refused > 0) openAccountDialog('upgrade')
    return added
  }, [addCompanyFromData, setNodes, reactFlow, waitForCommit])

  const expandPerson = useCallback(async (personId) => {
    track({ type: 'ui', section: 'administrator-expand' })
    const person = nodesRef.current.find(n => n.id === personId)
    // An objector is known by initials only, so there is no one to look up.
    if (!person || person.data.hidden) return 0
    
    // Check if already expanded
    if (expandedPersonsRef.current.has(personId)) {
      console.log(`Person ${shownName(person.data)} already expanded, skipping...`)
      return 0
    }
    // Not marked as expanded: after an upgrade the same click goes through.
    if (!canExpand(policyRef.current, levelOf(person))) return 0
    
    const { cacheKey, url } = personRecordsRequest(person.data)

    try {
      let data

      if (peopleCacheRef.current[cacheKey]) {
        data = peopleCacheRef.current[cacheKey]
      } else {
        const res = await fetchPastLimit(url, undefined, waitOutLimit(setThrottled))
        const result = await res.json().catch(() => null)
        // No answer is not "no firms": the person stays expandable.
        if (!result || res.status === 429 || res.status >= 500) {
          setPersonNote(`Nu s-au putut încărca firmele lui ${shownName(person.data)}. Încearcă din nou peste un minut.`)
          setTimeout(() => setPersonNote(null), 8000)
          return 0
        }
        if (!result.success || !result.data || result.data.length === 0) {
          // Mark as expanded even if no results to avoid retrying
          expandedPersonsRef.current.add(personId)
          return 0
        }
        
        data = result.data
        // Cache the result
        peopleCacheRef.current[cacheKey] = data
      }
      
      let found = 0
      let unread = 0

      // Only this node's person, never every namesake.
      const mine = recordsForPersonNode(data, person.data)
      if (mine[0]?.personKey && !person.data.personKey) {
        setNodes(prev => prev.map(n => (n.id === personId ? { ...n, data: { ...n.data, ...personFields(mine[0]) } } : n)))
      }
      for (const personData of mine) {
        
        // Add all their companies
        for (const company of personData.companies || []) {
          const cui = company.companyCui
          if (activeOnlyRef.current && !isActiveCompany(company)) continue
          if (skipProxiesRef.current && isProxyRole(company.role)) continue

          // Skip if already in graph
          if (nodesRef.current.find(n => n.id === `company-${cui}`)) continue

          // Fetch full company details
          try {
            const compRes = await fetchPastLimit(`/api/anaf/company/${cui}`, undefined, waitOutLimit(setThrottled))
            const compResult = await compRes.json().catch(() => null)
            if (!compResult?.success && compRes.status !== 404) unread++

            if (compResult?.success && compResult.data) {
              const compData = compResult.data
              if (!addCompanyFromData(compData, person.position, levelOf(person) + 1)) continue
              // Ensure edge exists between source person and company
              const companyNodeId = `company-${cui}`
              const edgeId = `${personId}->${companyNodeId}`
              setEdges(prev => {
                if (prev.find(e => e.id === edgeId)) return prev
                return [...prev, makeEdge(personId, companyNodeId, capitalizeRole(company.role || 'asociat'))]
              })
              found++
            }
          } catch (err) {
            console.error(`Error fetching company ${cui}:`, err)
            unread++
          }

          await new Promise(r => setTimeout(r, 50))
        }
      }

      // A firm that did not load leaves the person expandable: the next
      // Extinde reads only the firms still missing from the board.
      if (unread > 0) {
        setPersonNote(`Nu s-au putut încărca toate firmele lui ${shownName(person.data)}. Încearcă din nou peste un minut.`)
        setTimeout(() => setPersonNote(null), 8000)
        return found
      }
      expandedPersonsRef.current.add(personId)
      
      return found
    } catch (err) {
      console.error('Error in expandPerson:', err)
      setPersonNote(`Nu s-au putut încărca firmele lui ${shownName(person.data)}. Încearcă din nou peste un minut.`)
      setTimeout(() => setPersonNote(null), 8000)
      return 0
    }
  }, [addCompanyFromData])

  // "Extinde firma": one scan step centred on a single firm. Each person
  // linked to it is expanded in turn (already expanded people are skipped
  // inside expandPerson), so their other firms join the graph. The pause
  // between people matches addPersonToGraph: the API allows 30 calls a
  // minute per visitor and anafFetch does not back off on its own.
  const expandCompany = useCallback(async (companyId) => {
    track({ type: 'ui', section: 'company-expand' })
    const personIds = edgesRef.current
      .filter(e => e.source === companyId || e.target === companyId)
      .map(e => (e.source === companyId ? e.target : e.source))
      .filter(id => { const n = nodesRef.current.find(x => x.id === id); return n?.type === 'person' && !n.data.hidden })
      .filter(id => !expandedPersonsRef.current.has(id))
      .filter(id => canExpand(policyRef.current, levelOf(nodesRef.current.find(n => n.id === id))))
    const proxyOnly = skipProxiesRef.current ? proxyOnlyPersonIds(nodesRef.current) : new Set()
    let found = 0
    for (const pid of [...new Set(personIds)].filter(id => !proxyOnly.has(id))) {
      found += await expandPerson(pid)
      await new Promise(r => setTimeout(r, 400))
    }
    return found
  }, [expandPerson])

  // Whether Extinde on this node would pass the plan's last level: a person
  // at it, or a firm whose people still to expand all are. Only decides the
  // Pro prompt; expandPerson holds the line itself.
  const expandCapped = (node) => {
    if (!node || !policy.fromSeed) return false
    if (node.type === 'person') return !node.data.hidden && !canExpand(policy, levelOf(node))
    const proxyOnly = skipProxies ? proxyOnlyPersonIds(nodes) : new Set()
    const pending = edges.filter(e => e.source === node.id || e.target === node.id)
      .map(e => nodes.find(n => n.id === (e.source === node.id ? e.target : e.source)))
      .filter(n => n?.type === 'person' && !n.data.hidden && !expandedPersonsRef.current.has(n.id) && !proxyOnly.has(n.id))
    return pending.length > 0 && pending.every(n => !canExpand(policy, levelOf(n)))
  }

  // Initialize scan queue (shared by both auto and manual modes)
  const initScanQueue = useCallback(() => {
    const skip = skipProxiesRef.current
    const proxyOnly = skip ? proxyOnlyPersonIds(nodesRef.current) : new Set()
    const persons = nodesRef.current.filter(n => n.type === 'person' && traceablePerson(n.data) && !proxyOnly.has(n.id))
    if (persons.length === 0) return false

    const knownCuis = new Set(nodesRef.current.filter(n => n.type === 'company').map(n => String(n.data.cui)))
    // The plan is read once per scan: Pro and the switches settle after the
    // page loads, and a scan must not change rules halfway.
    const policy = policyRef.current
    const queue = persons.map(p => ({ personId: p.id, depth: policy.fromSeed ? levelOf(p) : 0 }))
      .sort((a, b) => a.depth - b.depth)

    scanQueueRef.current = queue
    scanStateRef.current = { scannedPersons: new Set(), knownCuis, totalFound: 0, currentDepth: 0, pendingCompanies: [], pendingPerson: null, proxiesSkipped: 0,
      startIds: new Set(nodesRef.current.map(n => n.id)), policy, nextPauseAt: policy.pauseEvery || Infinity, beyondReach: new Set() }
    setScanLog([])
    setScanProgress({ depth: 0, personsTotal: queue.length, personsDone: 0, companiesFound: 0 })
    setShowScanPanel(true)
    setScanLog([`→ Start Scan: ${queue.length} persoane inițiale | Depth max: ${Number.isFinite(policy.maxLevel) ? policy.maxLevel : 'nelimitat'}${skip ? ' | fără reprezentanți și lichidatori' : ''}`])
    return true
  }, [])

  // A scan waits out the rate limit: a throttled person read as "no firms"
  // ended the web early and still said COMPLET. Stop wakes the wait, and the
  // 429 then goes back as a failure.
  const scanFetch = useCallback((url, opts, log) => fetchPastLimit(url, opts, async (seconds) => {
    if (scanAbortRef.current) return false
    log(`⏳ Limita de cereri pe minut e atinsă. Reiau în ${seconds} s; Oprește încheie scanarea aici.`)
    setThrottled(true)
    await new Promise(resolve => {
      const timer = setTimeout(resolve, seconds * 1000)
      resumeScanRef.current = () => { clearTimeout(timer); resolve() }
    })
    resumeScanRef.current = null
    setThrottled(false)
    return !scanAbortRef.current
  }), [])

  // Fetch and filter companies for a person, store as pending. Returns the
  // list, or null when the person's firms could not be read.
  const fetchCompaniesForPerson = useCallback(async (personId, personData, log) => {
    const state = scanStateRef.current
    let peopleData
    const { cacheKey, url } = personRecordsRequest(personData)
    if (peopleCacheRef.current[cacheKey]) {
      peopleData = peopleCacheRef.current[cacheKey]
    } else {
      try {
        const res = await scanFetch(url, undefined, log)
        const result = await res.json()
        if (!res.ok || !result.success) return null
        peopleData = result.data || []
        peopleCacheRef.current[cacheKey] = peopleData
      } catch (err) {
        console.error('Error fetching people:', err)
        return null
      }
    }

    const node = nodesRef.current.find(n => n.id === personId)
    let companiesForPerson = recordsForPersonNode(peopleData, node?.data || personData)
      .flatMap(pd => pd.companies || [])
    if (skipProxiesRef.current) {
      const kept = companiesForPerson.filter(c => !isProxyRole(c.role))
      const skipped = companiesForPerson.length - kept.length
      if (skipped > 0) {
        state.proxiesSkipped += skipped
        log(`  ⏭ ${skipped} firme sărite: aici e doar reprezentant sau lichidator`)
      }
      companiesForPerson = kept
    }

    // Filter out already-known CUIs
    return companiesForPerson.filter(c => !state.knownCuis.has(String(c.companyCui)))
  }, [scanFetch])

  // Add one company to the graph, verify admin, queue new admins. Returns true if added.
  const addOneCompany = useCallback(async (comp, personId, personPosition, log) => {
    const state = scanStateRef.current
    const queue = scanQueueRef.current
    const cui = String(comp.companyCui)
    const source = nodesRef.current.find(n => n.id === personId)
    const hint = (source ? levelOf(source) : (state.pendingPerson?.depth || 0)) + 1

    if (state.knownCuis.has(cui)) return false
    state.knownCuis.add(cui)

    try {
      // Check batch cache first, fall back to individual fetch
      let compData = batchCacheRef.current[cui]
      if (!compData) {
        const compRes = await scanFetch(`/api/anaf/company/${cui}`, undefined, log)
        if (compRes.ok) {
          const compResult = await compRes.json()
          if (compResult.success && compResult.data) compData = compResult.data
        }
      }
      if (compData && addCompanyFromData(compData, personPosition, hint)) {
        // Ensure edge between source person and company (ANAF links them even if not in current admin list)
        const companyNodeId = `company-${cui}`
        const edgeId = `${personId}->${companyNodeId}`
        setEdges(prev => {
          if (prev.find(e => e.id === edgeId)) return prev
          return [...prev, makeEdge(personId, companyNodeId, capitalizeRole(comp.role || 'asociat'))]
        })
        state.totalFound++

        const admins = (compData.administrators || []).filter(traceablePerson)
        for (const admin of admins) {
          if (skipProxiesRef.current && isProxyRole(admin.role)) continue
          const pid = personNodeId(nodesRef.current, admin, cui)
          if (pid !== personId && !state.scannedPersons.has(pid)) {
            queue.push({ personId: pid, depth: (state.pendingPerson?.depth || 0) + 1 })
          }
        }

        log(`  ✅ +1 firmă: ${compData.name}`)
        setScanProgress(p => ({ ...p, companiesFound: (p?.companiesFound || 0) + 1 }))
        return true
      }
    } catch (err) {
      console.error(`Error fetching company ${cui}:`, err)
    }
    return false
  }, [addCompanyFromData, scanFetch])

  // AUTO mode step: process one full person (all their companies at once)
  const scanOneStepAuto = useCallback(async () => {
    const queue = scanQueueRef.current
    const state = scanStateRef.current
    const log = (m) => setScanLog(prev => [...prev.slice(-30), m])

    const item = nextScanItem(state, queue)
    if (!item) return false

    if (item.depth > state.currentDepth) {
      state.currentDepth = item.depth
      log(`━━━ Nivel ${state.currentDepth + 1}${ofMaxLevel(state.policy)} ━━━`)
    }

    // A person queued by the previous step may not be in nodesRef yet.
    await waitForCommit()
    state.scannedPersons.add(item.personId)
    const person = nodesRef.current.find(n => n.id === item.personId)
    if (!person) return true

    const fullName = shownName(person.data)
    log(`📍 ${fullName}...`)
    setScanProgress(p => ({ ...p, depth: state.currentDepth + 1, personsDone: state.scannedPersons.size, personsTotal: state.scannedPersons.size + queue.length }))

    state.pendingPerson = { personId: item.personId, depth: item.depth }
    const companies = await fetchCompaniesForPerson(item.personId, person.data, log)
    if (!companies) {
      if (!scanAbortRef.current) log(`  ⚠ Firmele lui ${fullName} nu au putut fi citite; rămâne de extins.`)
      state.pendingPerson = null
      return true
    }

    // Pre-fetch via batch if 5+ new CUIs — populates batchCacheRef for addOneCompany
    const newCuis = companies.filter(c => !state.knownCuis.has(String(c.companyCui))).map(c => String(c.companyCui))
    if (newCuis.length >= 5) {
      try {
        log(`  📦 Batch: ${newCuis.length} firme...`)
        const batchRes = await scanFetch('/api/anaf/company/batch', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ cuis: newCuis.slice(0, 100) })
        }, log)
        const batchResult = await batchRes.json()
        // Response format: { success: true, data: { found: [...] } }
        const items = batchResult?.data?.found || []
        for (const entry of items) {
          if (entry?.cui) batchCacheRef.current[String(entry.cui)] = entry
        }
        log(`  📦 Cached ${items.length}/${newCuis.length} din batch`)
      } catch (err) {
        console.error('Batch pre-fetch failed, will use individual requests:', err)
      }
    }

    let foundForPerson = 0
    const failedComps = []
    for (const comp of companies) {
      if (scanAbortRef.current) break
      const cui = String(comp.companyCui)
      if (state.knownCuis.has(cui)) continue
      const added = await addOneCompany(comp, item.personId, person.position, log)
      if (added) {
        foundForPerson++
      } else if (!batchCacheRef.current[cui]) {
        // Might have failed due to rate limiting — collect for retry
        state.knownCuis.delete(cui)
        failedComps.push(comp)
      }
      // Skip delay if data came from batch cache
      if (!batchCacheRef.current[cui]) {
        await new Promise(r => setTimeout(r, 400))
      }
    }

    // Retry failed CUIs via batch after a cooldown
    if (failedComps.length > 0 && !scanAbortRef.current) {
      log(`  🔄 Retry ${failedComps.length} firme eșuate...`)
      await new Promise(r => setTimeout(r, 3000))
      const retryCuis = failedComps.map(c => String(c.companyCui))
      try {
        const batchRes = await scanFetch('/api/anaf/company/batch', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ cuis: retryCuis.slice(0, 100) })
        }, log)
        const batchResult = await batchRes.json()
        const items = batchResult?.data?.found || []
        for (const entry of items) {
          if (entry?.cui) batchCacheRef.current[String(entry.cui)] = entry
        }
      } catch (err) {
        console.error('Batch retry failed:', err)
      }
      for (const comp of failedComps) {
        if (scanAbortRef.current) break
        const added = await addOneCompany(comp, item.personId, person.position, log)
        if (added) foundForPerson++
      }
    }

    if (!scanAbortRef.current) expandedPersonsRef.current.add(item.personId)
    state.pendingPerson = null

    if (foundForPerson > 0) {
      log(`  📊 Total +${foundForPerson} firme noi pentru ${fullName}`)
    }

    return true
  }, [fetchCompaniesForPerson, addOneCompany, waitForCommit, scanFetch])

  // MANUAL mode step: process one company at a time. If no pending companies, fetch next person.
  const scanOneStepManual = useCallback(async () => {
    const queue = scanQueueRef.current
    const state = scanStateRef.current
    const log = (m) => setScanLog(prev => [...prev.slice(-30), m])

    // If we have pending companies from a previous person, add the next one
    if (state.pendingCompanies.length > 0) {
      const comp = state.pendingCompanies.shift()
      const person = nodesRef.current.find(n => n.id === state.pendingPerson?.personId)
      await addOneCompany(comp, state.pendingPerson?.personId, person?.position, log)

      if (state.pendingCompanies.length === 0) {
        expandedPersonsRef.current.add(state.pendingPerson?.personId)
        log(`  📊 Toate firmele procesate pentru această persoană`)
        state.pendingPerson = null
      } else {
        log(`  ⏳ Încă ${state.pendingCompanies.length} firme de verificat...`)
      }
      return true
    }

    // No pending companies — fetch the next person
    const item = nextScanItem(state, queue)
    if (!item) return false

    if (item.depth > state.currentDepth) {
      state.currentDepth = item.depth
      log(`━━━ Nivel ${state.currentDepth + 1}${ofMaxLevel(state.policy)} ━━━`)
    }

    state.scannedPersons.add(item.personId)
    const person = nodesRef.current.find(n => n.id === item.personId)
    if (!person) return true

    const fullName = shownName(person.data)
    log(`📍 ${fullName}...`)
    setScanProgress(p => ({ ...p, depth: state.currentDepth + 1, personsDone: state.scannedPersons.size, personsTotal: state.scannedPersons.size + queue.length }))

    const companies = await fetchCompaniesForPerson(item.personId, person.data, log)
    if (!companies) {
      if (!scanAbortRef.current) log(`  ⚠ Firmele lui ${fullName} nu au putut fi citite; rămâne de extins.`)
      return true
    }
    state.pendingPerson = { personId: item.personId, depth: item.depth }

    if (companies.length === 0) {
      log(`  — nimic nou`)
      expandedPersonsRef.current.add(item.personId)
      state.pendingPerson = null
      return true
    }

    if (companies.length === 1) {
      // Only one company — add it directly
      await addOneCompany(companies[0], item.personId, person.position, log)
      expandedPersonsRef.current.add(item.personId)
      state.pendingPerson = null
    } else {
      // Multiple companies — add first, store rest as pending
      const first = companies.shift()
      state.pendingCompanies = companies
      await addOneCompany(first, item.personId, person.position, log)
      log(`  ⏳ Încă ${state.pendingCompanies.length} firme de verificat...`)
    }

    return true
  }, [fetchCompaniesForPerson, addOneCompany])

  // Check if scan queue has remaining work
  const hasScanWork = useCallback(() => {
    const queue = scanQueueRef.current
    const state = scanStateRef.current
    if (state.pendingCompanies.length > 0) return true
    return queue.some(q => q.depth < state.policy.maxLevel && !state.scannedPersons.has(q.personId))
  }, [])

  // Finalize scan: cleanup orphans, layout, log summary
  const finalizeScan = useCallback(async (log) => {
    await waitForCommit()
    const state = scanStateRef.current

    // Remove orphan nodes (not connected to the main graph)
    const allEdges = edgesRef.current
    const connectedNodeIds = new Set()
    for (const e of allEdges) { connectedNodeIds.add(e.source); connectedNodeIds.add(e.target) }
    const adj = new Map()
    for (const id of connectedNodeIds) { adj.set(id, new Set()) }
    for (const e of allEdges) { adj.get(e.source)?.add(e.target); adj.get(e.target)?.add(e.source) }
    const visited = new Set()
    const components = []
    for (const startId of connectedNodeIds) {
      if (visited.has(startId)) continue
      const component = new Set()
      const bfsQueue = [startId]
      while (bfsQueue.length > 0) {
        const id = bfsQueue.shift()
        if (visited.has(id)) continue
        visited.add(id)
        component.add(id)
        for (const neighbor of (adj.get(id) || [])) { if (!visited.has(neighbor)) bfsQueue.push(neighbor) }
      }
      components.push(component)
    }
    // Every group holding a node from before the scan stays: the board can
    // carry earlier investigations, and keeping only the largest group wiped
    // them (2026-10-25). Only what the scan added and left unattached goes.
    const startIds = state.startIds
    const kept = new Set(startIds || nodesRef.current.map(n => n.id))
    for (const component of components) {
      if ([...component].some(id => kept.has(id))) for (const id of component) kept.add(id)
    }
    const cleanedNodes = nodesRef.current.filter(n => kept.has(n.id))
    const cleanedEdges = allEdges.filter(e => kept.has(e.source) && kept.has(e.target))
    const removed = nodesRef.current.length - cleanedNodes.length
    if (removed > 0) log(`🧹 ${removed} noduri orfane eliminate`)

    log(`━━━━━━━━━━━━━━━━━━━━━━━━━━`)
    log(`🎯 ${scanAbortRef.current ? 'OPRIT' : 'COMPLET'}: ${cleanedNodes.filter(n => n.type === 'company').length} firme | ${cleanedNodes.filter(n => n.type === 'person').length} persoane | ${cleanedEdges.length} conexiuni`)
    log(`📊 Adăugate total: +${state.totalFound} firme`)
    const beyondFree = state.policy?.free ? [...state.beyondReach].filter(id => !state.scannedPersons.has(id)).length : 0
    if (beyondFree > 0) log(`🔒 Planul gratuit se oprește la ${state.policy.maxLevel} niveluri de la punctul de pornire: ${beyondFree} ${beyondFree === 1 ? 'persoană rămâne neexplorată' : 'persoane rămân neexplorate'}. Pro continuă pânza automat, fără limită.`)

    const layouted = getLayoutedElements(cleanedNodes, cleanedEdges)
    setNodes(layouted.nodes)
    setEdges(layouted.edges)
    // No layout shows a whole scan legibly on a phone, so it opens on the firm
    // the scan started from and its people; a pinch out shows the rest.
    const card = lastCardRef.current
    const seedId = cleanedNodes.find(n => card?.screen === 'company' && n.id === `company-${card.cui}`)?.id
      || cleanedNodes.find(n => n.type === 'company')?.id
    const focus = window.innerWidth <= MOBILE_MAX && seedId
      ? [seedId, ...cleanedEdges.filter(e => e.source === seedId || e.target === seedId).map(e => e.source === seedId ? e.target : e.source)]
      : null
    setTimeout(() => {
      try { reactFlow.fitView({ padding: 0.2, duration: 1000, ...(focus && { nodes: focus.map(id => ({ id })), maxZoom: 0.9 }) }) } catch {}
    }, 300)

    // Build summary from the final graph data
    const finalCompanies = cleanedNodes.filter(n => n.type === 'company')
    const finalPersons = cleanedNodes.filter(n => n.type === 'person')
    const inactive = finalCompanies.filter(c => c.data.inactive || c.data.statusLabel?.toLowerCase().includes('radiat') || c.data.statusLabel?.toLowerCase().includes('dizolv'))
    const keyPersons = finalPersons
      .map(p => ({ name: shownName(p.data), count: p.data.connectedCompanies?.length || 0 }))
      .filter(p => p.count >= 2)
      .sort((a, b) => b.count - a.count)
      .slice(0, 10)

    setScanSummary({
      totalCompanies: finalCompanies.length,
      totalPersons: finalPersons.length,
      totalConnections: cleanedEdges.length,
      newCompanies: state.totalFound,
      personsScanned: state.scannedPersons.size,
      depthReached: state.currentDepth + 1,
      inactive,
      keyPersons,
      orphansRemoved: removed,
      proxiesSkipped: state.proxiesSkipped || 0,
      beyondFree,
    })
  }, [reactFlow, setNodes, setEdges, waitForCommit])

  // The automatic loop, from Deep Scan and from Continuă automat. An unlimited
  // scan stops every SCAN_PAUSE_EVERY new firms until Continuă (or Stop):
  // the board stays light enough to read, and the tab does not freeze.
  const runAutoScan = useCallback(async (log) => {
    const state = scanStateRef.current
    const every = state.policy.pauseEvery
    while (!scanAbortRef.current) {
      const hasMore = await scanOneStepAuto()
      if (!hasMore) break
      if (!every || state.totalFound < state.nextPauseAt || scanAbortRef.current || !hasScanWork()) continue
      state.nextPauseAt = nextPauseAt(state.totalFound, every)
      log(`⏸ Pauză la ${state.totalFound} firme noi, ca pagina să rămână ușoară. Continuă duce pânza mai departe.`)
      setScanPaused(true)
      await new Promise(resolve => { resumeScanRef.current = resolve })
      resumeScanRef.current = null
      setScanPaused(false)
    }
  }, [scanOneStepAuto, hasScanWork])

  // AUTO mode: run the full scan loop
  const deepScan = useCallback(async () => {
    if (!initScanQueue()) return
    scanAbortRef.current = false
    await new Promise(r => setTimeout(r, 50))
    setIsScanning(true)
    const log = (m) => setScanLog(prev => [...prev.slice(-30), m])

    await runAutoScan(log)

    setIsScanning(false)
    finalizeScan(log)
  }, [initScanQueue, runAutoScan, finalizeScan])

  const stopScan = () => {
    scanAbortRef.current = true
    resumeScanRef.current?.()
  }
  const resumeScan = () => resumeScanRef.current?.()

  // MANUAL mode: initialize
  const initManualScan = useCallback(() => {
    if (!initScanQueue()) return
    scanAbortRef.current = false
    setManualScanActive(true)
  }, [initScanQueue])

  // MANUAL mode: one step (one company at a time)
  const nextManualStep = useCallback(async () => {
    setManualStepBusy(true)

    const hasMore = await scanOneStepManual()

    await new Promise(r => setTimeout(r, 150))

    if (!hasMore || !hasScanWork()) {
      const log = (m) => setScanLog(prev => [...prev.slice(-30), m])
      finalizeScan(log)
      setManualScanActive(false)
    }

    setManualStepBusy(false)
  }, [scanOneStepManual, hasScanWork, finalizeScan, reactFlow, setNodes, setEdges])

  // Switch from manual to auto mid-scan: finish the rest automatically
  const continueAutomatic = useCallback(async () => {
    setManualScanActive(false)
    setScanMode('auto')
    scanAbortRef.current = false
    setIsScanning(true)
    const log = (m) => setScanLog(prev => [...prev.slice(-30), m])
    log(`🔄 Continuare automată...`)

    await runAutoScan(log)

    setIsScanning(false)
    finalizeScan(log)
  }, [runAutoScan, finalizeScan])

  // One VIES call per company per session: the ref dedupes concurrent
  // selections, which the cache state alone cannot do because it settles
  // only after the fetch resolves.
  const checkVies = useCallback(async (cui) => {
    if (!cui || viesRequestedRef.current.has(cui)) return
    viesRequestedRef.current.add(cui)
    // A sole trader without a public CUI has no VAT number VIES could know,
    // and its token must not leave for a third party either.
    if (!isPublicCui(cui)) {
      setViesCache(prev => ({ ...prev, [cui]: { error: 'Persoană fizică autorizată fără CUI public: nu are cod de TVA în VIES.' } }))
      return
    }
    setViesCache(prev => ({ ...prev, [cui]: { loading: true } }))
    try {
      const res = await fetch(`/api/vies/${cui}`)
      const data = await res.json()
      if (!data.success) throw new Error(data.error || 'VIES indisponibil')
      setViesCache(prev => ({ ...prev, [cui]: { loading: false, ...data.data } }))
    } catch (err) {
      console.error('VIES check error:', err.message)
      // Deliberately keep the key: the effect below reruns on every node
      // position change, so releasing it would refetch for as long as the
      // user drags a company whose check failed.
      setViesCache(prev => ({ ...prev, [cui]: { loading: false, error: true } }))
    }
  }, [])

  useEffect(() => {
    // VIES answers are Pro; a free account sees a static preview, so asking
    // the Commission for it would be wasted.
    if (isPro && selectedNode?.type === 'company') checkVies(selectedNode.data.cui)
  }, [isPro, selectedNode, checkVies])

  const checkSanctions = useCallback(async (name, type = 'person') => {
    if (sanctionsCache[name] && !sanctionsCache[name].error) return sanctionsCache[name]
    // A card asks on open ('silent'); only a click is a tracked action.
    if (type !== 'silent') track({ type: 'ui', section: 'sanctions-check' })
    
    try {
      // Cached by name, so an answer that lands after the card moved on is kept.
      const res = await pastLimit(() => fetch(`/api/sanctions/search?q=${encodeURIComponent(name)}&limit=5`), sleepWait())
      const data = await res.json().catch(() => null)
      // An outage must read as "could not check", never as a clean result.
      if (!res.ok || !data?.success) {
        const failed = { checked: true, error: true, found: false, count: 0, results: [] }
        setSanctionsCache(prev => ({ ...prev, [name]: failed }))
        return failed
      }
      const matches = data.data?.matches || []
      const result = {
        checked: true,
        found: matches.length > 0,
        count: matches.length,
        results: matches.map(m => ({
          id: m.ref,
          name: m.name,
          schema: m.kind === 'person' ? 'Persoană' : 'Entitate',
          topics: [m.list, m.program].filter(Boolean),
        })),
      }

      setSanctionsCache(prev => ({ ...prev, [name]: result }))
      return result
    } catch (err) {
      console.error('Sanctions check error:', err)
      const failed = { checked: true, error: true, found: false, count: 0, results: [] }
      setSanctionsCache(prev => ({ ...prev, [name]: failed }))
      return failed
    }
  }, [sanctionsCache])

  const checkSanctionsFor = useCallback((name, opts) => checkSanctions(name, opts?.silent ? 'silent' : 'person'), [checkSanctions])

  // The result carries its CUI, and an answer for an older run (another firm,
  // or the same firm run again) is dropped. A big firm's court cases can
  // still be loading on the data server: the answer says pending, the card
  // shows what is known and the page asks again, a few times.
  const riskReqRef = useRef(0)
  const analyzeRisk = useCallback(async (cui) => {
    track({ type: 'ui', section: 'risk-analysis' })
    const id = ++riskReqRef.current
    setLoadingRisk(cui)
    setRiskAnalysis(null)
    for (let attempt = 1; ; attempt++) {
      let next
      try {
        next = await fetchRisk(cui)
      } catch (err) {
        console.error('Risk analysis error:', err)
        next = { error: 'failed' }
      }
      if (id !== riskReqRef.current) return
      const polling = Boolean(next.pending) && attempt <= RISK_REASKS
      setRiskAnalysis({ cui, ...next, polling })
      setLoadingRisk(null)
      if (!polling) return
      await new Promise(r => setTimeout(r, RISK_REASK_MS))
      if (id !== riskReqRef.current) return
    }
  }, [])

  // The figures wait out a throttled answer for up to 70 s, long enough to
  // land after another node is selected; a newer load or clear drops them.
  const finReqRef = useRef(0)
  const clearFinancials = useCallback(() => { finReqRef.current++; setFinancials(null); setLoadingFinancials(false) }, [])
  const loadFinancials = useCallback(async (cui) => {
    const id = ++finReqRef.current
    const current = () => id === finReqRef.current
    track({ type: 'ui', section: 'financials' })
    setLoadingFinancials(true); setFinancials(null)
    try {
      const years = await fetchFinancialYears(cui, sleepWait({ before: current }))
      if (current()) setFinancials(years)
    } catch (err) {
      console.error('Error loading financials:', err)
      if (current()) setFinancials(false)
    } finally {
      if (current()) setLoadingFinancials(false)
    }
  }, [])
  // Figures belong to one node. Adding a firm or a person selects it from
  // many places, so the selection itself drops the figures and any load
  // still waiting out the limit.
  useEffect(() => { clearFinancials() }, [selectedNodeId, clearFinancials])

  // Export and import are Pro (owner, 2026-10-05). The file is a readable
  // document, not a dump of the canvas: companies, people and the links
  // between them, with the raw graph kept under `graph` so import restores
  // the board exactly. Files exported before this format (top-level nodes)
  // still import.
  const exportJson = () => {
    if (!isPro) { openAccountDialog('upgrade'); return }
    track({ type: 'ui', section: 'export-json' })
    const companies = nodes.filter(n => n.type === 'company').map(n => {
      const d = n.data || {}
      const cached = companyCache[d.cui] || {}
      return {
        cui: d.cui, name: d.name, status: d.statusLabel || null, legalForm: d.legalForm || null,
        caen: d.caenCode || null, address: d.address || null, county: d.county || null, locality: d.locality || null,
        registrationNumber: cached.reg || null, registrationDate: cached.registrationDate || null,
        administrators: (cached.administrators || []).map(a => ({ name: shownName(a) || null, role: a.role })),
        url: `https://www.paianjenul.ro/investigate?cui=${d.cui}`,
      }
    })
    const people = nodes.filter(n => n.type === 'person').map(n => ({
      name: shownName(n.data), role: n.data?.role || null,
      companies: (n.data?.connectedCompanies || []).map(c => ({ cui: c.cui, name: c.name })),
    }))
    const label = id => shownName(nodes.find(n => n.id === id)?.data) || id
    const links = edges.map(e => ({ from: label(e.source), to: label(e.target), relation: e.label || e.data?.role || null }))
    const doc = {
      format: 'paianjenul.investigation',
      version: 2,
      exportedAt: new Date().toISOString(),
      source: 'https://www.paianjenul.ro (date publice ONRC și ANAF)',
      summary: { companies: companies.length, people: people.length, links: links.length },
      companies, people, links,
      graph: { nodes, edges, cache: companyCache },
    }
    const b = new Blob([JSON.stringify(doc, null, 2) + '\n'], { type: 'application/json' }); const u = URL.createObjectURL(b)
    const a = document.createElement('a'); a.href = u; a.download = `paianjenul-investigatie-${new Date().toISOString().slice(0, 10)}.json`; a.click(); URL.revokeObjectURL(u)
  }
  const openImport = () => {
    if (!isPro) { openAccountDialog('upgrade'); return }
    fileInputRef.current?.click()
  }
  const importJson = (e) => {
    const f = e.target.files?.[0]; if (!f) return
    const reader = new FileReader()
    reader.onload = (ev) => {
      try {
        const raw = JSON.parse(ev.target.result)
        const d = raw.graph && Array.isArray(raw.graph.nodes) ? raw.graph : raw
        if (Array.isArray(d.nodes)) {
          setNodes(backfillLevels(d.nodes, d.edges || [])); setEdges(d.edges || []); if (d.cache) setCompanyCache(d.cache)
          setLastCard(null)
          go({ screen: 'network' })
          setTimeout(() => { try { reactFlow.fitView({ padding: 0.2, duration: 800 }) } catch {} }, 300)
        }
      } catch {}
    }
    reader.readAsText(f); e.target.value = ''
  }
  const deleteNode = useCallback((nodeId) => {
    const node = nodes.find(n => n.id === nodeId)
    if (!node) return

    // Remove node
    setNodes(prev => prev.filter(n => n.id !== nodeId))
    
    // Remove all edges connected to this node
    setEdges(prev => prev.filter(e => e.source !== nodeId && e.target !== nodeId))

    // If deleting a company, update connected persons
    if (node.type === 'company') {
      const cui = node.data.cui
      setNodes(prev => {
        const updated = prev.map(n => {
          if (n.type === 'person' && n.data.connectedCompanies) {
            const updatedCompanies = n.data.connectedCompanies.filter(c => c.cui !== cui)
            return { ...n, data: { ...n.data, connectedCompanies: updatedCompanies } }
          }
          return n
        })
        // Remove persons with no more companies (orphaned nodes)
        return updated.filter(n => {
          if (n.type === 'person') {
            return (n.data.connectedCompanies?.length || 0) > 0
          }
          return true
        })
      })
      // Remove from cache
      setCompanyCache(prev => {
        const newCache = { ...prev }
        delete newCache[cui]
        return newCache
      })
    }

    // If deleting a person, update connected companies
    if (node.type === 'person') {
      const personId = nodeId
      setNodes(prev => prev.map(n => {
        if (n.type === 'company' && n.data.administrators) {
          const updated = n.data.administrators.filter(a => personNodeId(prev, a, n.data.cui) !== personId)
          return { ...n, data: { ...n.data, administrators: updated } }
        }
        return n
      }))
    }

    // Close sidebar if deleting selected node
    if (selectedNodeId === nodeId) setSelectedNodeId(null)
    setHighlightedPath(null)
  }, [nodes, selectedNodeId])

  const resetInvestigation = () => {
    setNodes([]); setEdges([]); setSelectedNodeId(null)
    setCompanyCache({}); setSearchResults([]); setPersonResults([]); setHasSearched(false); setHighlightedPath(null); setHeatMode(false); setScanLog([]); setShowScanPanel(false)
    setManualScanActive(false); setManualStepBusy(false)
    scanQueueRef.current = []
    scanStateRef.current = { scannedPersons: new Set(), knownCuis: new Set(), totalFound: 0, currentDepth: 0, pendingCompanies: [], pendingPerson: null }
    searchCacheRef.current = {}
    localStorage.removeItem('paianjen-autosave')
  }

  const onNodeClick = useCallback((event, node) => {
    if (event.shiftKey && selectedNodeId && selectedNodeId !== node.id) {
      const result = findShortestPath(nodes, edges, selectedNodeId, node.id)
      const fromNode = nodes.find(n => n.id === selectedNodeId)
      if (result) {
        setHighlightedPath({
          nodeIds: new Set(result.nodeIds), edgeIds: new Set(result.edgeIds),
          from: shownName(fromNode?.data) || selectedNodeId, to: shownName(node.data) || node.id,
          steps: result.nodeIds.length - 1
        })
      } else {
        setHighlightedPath({
          nodeIds: new Set(), edgeIds: new Set(),
          from: shownName(fromNode?.data) || selectedNodeId, to: shownName(node.data) || node.id,
          steps: -1
        })
      }
      return
    }
    setSelectedNodeId(node.id); setHighlightedPath(null)
  }, [selectedNodeId, nodes, edges])

  const onPaneClick = useCallback(() => { setSelectedNodeId(null); setHighlightedPath(null) }, [])

  const onFindPath = useCallback((sourceId, targetId) => {
    track({ type: 'ui', section: 'find-path' })
    const result = findShortestPath(nodes, edges, sourceId, targetId)
    const fromNode = nodes.find(n => n.id === sourceId)
    const toNode = nodes.find(n => n.id === targetId)
    if (result) {
      setHighlightedPath({
        nodeIds: new Set(result.nodeIds), edgeIds: new Set(result.edgeIds),
        from: shownName(fromNode?.data) || sourceId, to: shownName(toNode?.data) || targetId,
        steps: result.nodeIds.length - 1
      })
    } else {
      setHighlightedPath({
        nodeIds: new Set(), edgeIds: new Set(),
        from: shownName(fromNode?.data) || sourceId, to: shownName(toNode?.data) || targetId,
        steps: -1
      })
    }
  }, [nodes, edges])
  const onConnect = useCallback((conn) => {
    setEdges(prev => addEdge({ ...conn, label: 'Conexiune manuala', type: 'spider' }, prev))
  }, [setEdges])

  // Degree centrality: count edges per node
  const nodeDegrees = useMemo(() => {
    const deg = new Map()
    for (const n of nodes) deg.set(n.id, 0)
    for (const e of edges) {
      deg.set(e.source, (deg.get(e.source) || 0) + 1)
      deg.set(e.target, (deg.get(e.target) || 0) + 1)
    }
    return deg
  }, [nodes, edges])

  // Top connected nodes for the ranking panel
  const topNodes = useMemo(() => {
    return [...nodeDegrees.entries()]
      .filter(([, d]) => d > 0)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 10)
      .map(([id, degree]) => {
        const node = nodes.find(n => n.id === id)
        return { id, degree, name: shownName(node?.data) || id, type: node?.type }
      })
  }, [nodeDegrees, nodes])

  // Top node IDs for heat mode (top 30% or at least top 3)
  const heatTopIds = useMemo(() => {
    if (!heatMode || topNodes.length === 0) return null
    const threshold = Math.max(3, Math.ceil(topNodes.length * 0.3))
    return new Set(topNodes.slice(0, threshold).map(t => t.id))
  }, [heatMode, topNodes])

  // Focus precedence: a highlighted path wins, then the selected node and its
  // direct neighbours, then the heat map. Outside the focus, notes fade and
  // threads turn grey; inside it, pins and threads take the accent.
  const focus = useMemo(() => {
    if (highlightedPath?.nodeIds?.size > 0) {
      return { kind: 'path', nodes: highlightedPath.nodeIds, edges: highlightedPath.edgeIds }
    }
    if (selectedNodeId && nodes.some(n => n.id === selectedNodeId)) {
      const near = new Set([selectedNodeId])
      const hot = new Set()
      for (const e of edges) {
        if (e.source === selectedNodeId) { near.add(e.target); hot.add(e.id) }
        else if (e.target === selectedNodeId) { near.add(e.source); hot.add(e.id) }
      }
      return { kind: 'selection', nodes: near, edges: hot }
    }
    if (heatTopIds) {
      const hot = new Set(edges.filter(e => heatTopIds.has(e.source) && heatTopIds.has(e.target)).map(e => e.id))
      return { kind: 'heat', nodes: heatTopIds, edges: hot }
    }
    return null
  }, [highlightedPath, selectedNodeId, nodes, edges, heatTopIds])

  const styledNodes = useMemo(() => {
    return nodes.map(n => {
      const inFocus = !focus || focus.nodes.has(n.id)
      return {
        ...n,
        data: {
          ...n.data,
          _sel: n.id === selectedNodeId,
          _hot: !!focus && inFocus,
          _dim: !inFocus,
        }
      }
    })
  }, [nodes, focus, selectedNodeId])

  // Stored stroke, arrowheads and the old smoothstep type of manual
  // connections are dropped here, so autosaves and imports from older builds
  // render in the current palette.
  const styledEdges = useMemo(() => {
    return edges.map(e => {
      let tone = 'hot'
      if (focus) {
        const inFocus = focus.edges.has(e.id)
        tone = inFocus ? (focus.kind === 'path' ? 'path' : 'hot')
          : (focus.nodes.has(e.source) || focus.nodes.has(e.target)) && focus.kind !== 'path' ? 'base' : 'faded'
      }
      return {
        ...e, type: 'spider', animated: false, style: undefined, markerEnd: undefined, zIndex: 0,
        data: { ...e.data, _tone: tone },
      }
    })
  }, [edges, focus])

  // ── Screens and URL (task 747) ─────────────────────────────────────────
  // One page, five screens: home, results, company, person, network. The URL
  // carries ?q=, ?cui= and ?view=network|map so the landing handoff and the
  // /firma network links (?cui=&view=network) keep working; history.state
  // carries the rest so the back button walks the screens. A CNP never
  // reaches the URL.
  const [screen, setScreen] = useState('home')
  const [cardState, setCardState] = useState(null) // { cui, loading?, data?, error? }
  const [personState, setPersonState] = useState(null) // { name, loading?, data? }
  const [lastCard, setLastCard] = useState(null) // { screen, cui?, person?, label }
  const lastCardRef = useRef(lastCard)
  lastCardRef.current = lastCard
  const [lastQuery, setLastQuery] = useState('')
  const [topOpen, setTopOpen] = useState(false)
  const lastQueryRef = useRef('')
  lastQueryRef.current = lastQuery
  const cardStateRef = useRef(null)
  cardStateRef.current = cardState
  const isProRef = useRef(isPro)
  isProRef.current = isPro

  const cardReqRef = useRef(0)
  const loadCompanyCard = useCallback(async (cui) => {
    const id = ++cardReqRef.current
    setCardState({ cui, loading: true })
    setRiskAnalysis(null)
    // Opening another firm ends the wait.
    const wait = sleepWait({ before: () => {
      if (id !== cardReqRef.current) return false
      setCardState({ cui, loading: true, throttled: true })
    } })
    try {
      const res = await fetchPastLimit(`/api/anaf/company/${cui}`, undefined, wait)
      const result = await res.json()
      if (id !== cardReqRef.current) return
      if (!result?.success || !result.data) { setCardState({ cui, error: true }); return }
      recordGateView(cui)
      track({
        type: 'company_view', cui, name: result.data.name,
        county: result.data.county, locality: result.data.locality, caen: result.data.caenCode,
      })
      setCompanyCache(prev => ({ ...prev, [result.data.cui]: result.data }))
      setCardState({ cui, data: result.data })
    } catch {
      if (id === cardReqRef.current) setCardState({ cui, error: true })
    }
  }, [])

  useEffect(() => {
    if (isPro && screen === 'company' && cardState?.data) checkVies(cardState.data.cui)
  }, [isPro, screen, cardState, checkVies])

  const personReqRef = useRef(0)
  // Opens one person from a name. ref.personKey or ref.anchorCui (the firm it
  // was opened from) picks the record; namesakes are never merged, and when
  // nothing tells them apart the card asks which one.
  const loadPersonByName = useCallback(async (name, ref = {}) => {
    const id = ++personReqRef.current
    const live = () => id === personReqRef.current
    setPersonState({ name, loading: true })
    const newWait = () => sleepWait({ before: () => { if (!live()) return false; setPersonState({ name, loading: true, throttled: true }); return true } })
    try {
      const { persons, peopleLocked, peopleFailed } = await lookupPeople(name, 0.99, newWait)
      if (!live()) return
      if (peopleLocked) { setPersonState({ name, data: null }); openAccountDialog('upgrade'); return }
      if (persons.length === 0) { setPersonState({ name, data: null, failed: peopleFailed }); return }
      const key = ref.personKey && !String(ref.personKey).startsWith('pfa-') ? ref.personKey : null
      const anchor = ref.anchorCui != null ? String(ref.anchorCui) : null
      const pick = (key && persons.find(p => p.personKey === key)) ||
        (anchor && persons.find(p => p.companies.some(c => String(c.companyCui) === anchor))) ||
        (persons.length === 1 && !key && !anchor ? persons[0] : null)
      if (pick) setPersonState({ name, data: pick })
      else setPersonState({ name, data: null, choices: persons })
    } catch {
      if (live()) setPersonState({ name, data: null, failed: true })
    }
  }, [])

  const urlFor = (st) => {
    const p = new URLSearchParams()
    if ((st.screen === 'results' || st.screen === 'person') && st.q) p.set('q', st.q)
    if ((st.screen === 'company' || st.screen === 'network') && st.cui != null && isPublicCui(st.cui)) p.set('cui', String(st.cui))
    if (st.screen === 'network') p.set('view', 'network')
    const qs = p.toString()
    return window.location.pathname + (qs ? `?${qs}` : '')
  }

  // Shows a screen from a history entry or the URL, loading what it needs.
  const applyNav = (st) => {
    setScreen(st.screen)
    if (st.screen === 'company' && st.cui != null && cardStateRef.current?.cui !== st.cui) loadCompanyCard(st.cui)
    if (st.screen === 'person') {
      if (st.person) setPersonState({ name: st.person.name, data: st.person })
      else if (st.personName) loadPersonByName(st.personName, { personKey: st.personKey, anchorCui: st.anchorCui })
    }
    if (st.screen === 'results' && st.q && st.q !== lastQueryRef.current) {
      setSearchQuery(st.q); setLastQuery(st.q); runSearch(st.q)
    }
  }
  const applyNavRef = useRef(applyNav)
  applyNavRef.current = applyNav

  const go = useCallback((st, { replace = false } = {}) => {
    setScreen(st.screen)
    try { window.history[replace ? 'replaceState' : 'pushState']({ inv: st }, '', urlFor(st)) } catch {}
    window.scrollTo(0, 0)
  }, [])

  const openCompany = useCallback((rawCui, opts = {}) => {
    const cui = companyId(rawCui)
    if (cui == null) return
    if (!gateUnlocked()) {
      const views = gateViews()
      if (!views.includes(String(cui)) && views.length >= FREE_COMPANY_VIEWS) {
        pendingGateCuiRef.current = { cui, mode: 'card', opts }
        setGateOpen(true)
        return
      }
    }
    go({ screen: 'company', cui, q: lastQueryRef.current }, opts)
    if (!(cardStateRef.current?.cui === cui && cardStateRef.current.data)) loadCompanyCard(cui)
  }, [go, loadCompanyCard])

  // p is a full record from search, or a reference { name, personKey,
  // anchorCui } from a firm or a network node, or a bare name.
  const openPerson = useCallback((p) => {
    if (typeof p === 'string') p = { name: p }
    if (!Array.isArray(p.companies)) {
      const ref = { personKey: p.personKey || null, anchorCui: p.anchorCui ?? null }
      go({ screen: 'person', q: lastQueryRef.current, personName: p.name, ...ref })
      loadPersonByName(p.name, ref)
      return
    }
    setPersonState({ name: p.name, data: p })
    go({ screen: 'person', q: lastQueryRef.current, person: p })
  }, [go, loadPersonByName])

  const submitSearch = useCallback((raw) => {
    const q = (raw || '').trim()
    if (!q) return
    if (/^\d+$/.test(q)) { openCompany(q); return }
    setSearchQuery(q)
    setLastQuery(q)
    go({ screen: 'results', q })
    runSearch(q)
  }, [go, openCompany, runSearch])

  // The board mounts with the network screen, so fit once it has measured
  // the nodes and again after the first layout settles.
  const fitSoon = useCallback(() => {
    for (const delay of [350, 1000]) {
      setTimeout(() => { try { reactFlow.fitView({ padding: 0.25, duration: 600, maxZoom: 1.1 }) } catch {} }, delay)
    }
  }, [reactFlow])

  // "Vezi rețeaua" seeds the graph with the company the card already holds,
  // through the same addCompanyFromData that addCompanyToGraph uses.
  const openNetworkForCompany = useCallback((company) => {
    const id = `company-${company.cui}`
    if (!nodesRef.current.find(n => n.id === id) && !addCompanyFromData(company)) openAccountDialog('upgrade')
    // On a phone the details sheet would cover half the graph the visitor
    // just asked to see; a tap on a node opens it.
    setSelectedNodeId(window.innerWidth <= MOBILE_MAX ? null : id)
    setHighlightedPath(null)
    setLastCard({ screen: 'company', cui: company.cui, label: company.name })
    go({ screen: 'network', cui: company.cui })
    fitSoon()
  }, [addCompanyFromData, go, fitSoon])

  const openNetworkForPerson = useCallback((person, shown) => {
    const pid = personNodeId(nodesRef.current, person)
    setLastCard({ screen: 'person', person, label: person.name })
    go({ screen: 'network' })
    if (nodesRef.current.find(n => n.id === pid) && shown.every(c => nodesRef.current.find(n => n.id === `company-${c.companyCui}`))) {
      setSelectedNodeId(window.innerWidth <= MOBILE_MAX ? null : pid)
      fitSoon()
      return
    }
    addPersonToGraph({ ...person, companies: shown })
  }, [go, fitSoon, addPersonToGraph])

  // A board reached without opening a card first (Continuă investigația, an
  // import, a reload or a shared link) still has a fișă to go back to: the
  // node the investigation started from, the first company on the board.
  const originCard = useMemo(() => {
    const co = nodes.find(n => n.type === 'company' && n.data?.cui)
    if (co) return { screen: 'company', cui: co.data.cui, label: co.data.name, nodeId: co.id }
    const pe = nodes.find(n => n.type === 'person' && n.data?.name)
    return pe ? { screen: 'person', person: { name: pe.data.name, personKey: pe.data.personKey, anchorCui: pe.data.connectedCompanies?.[0]?.cui }, label: pe.data.name, nodeId: pe.id } : null
  }, [nodes])
  const backCard = lastCard || originCard

  const backToCard = useCallback(() => {
    if (!backCard) { go({ screen: 'home' }); return }
    if (backCard.screen === 'company') openCompany(backCard.cui)
    else openPerson(backCard.person)
  }, [backCard, go, openCompany, openPerson])

  const continueInvestigation = useCallback(() => {
    if (!lastCard && originCard) {
      setLastCard(originCard)
      setSelectedNodeId(window.innerWidth <= MOBILE_MAX ? null : originCard.nodeId)
    }
    go({ screen: 'network', cui: (lastCard || originCard)?.cui })
    fitSoon()
  }, [lastCard, originCard, go, fitSoon])

  const openCardForNode = useCallback((node) => {
    if (node.type === 'company') openCompany(node.data.cui)
    else if (node.data.locked) openAccountDialog('upgrade')
    else openPerson({ name: node.data.name, personKey: node.data.personKey, anchorCui: node.data.connectedCompanies?.[0]?.cui })
  }, [openCompany, openPerson])

  // First load: the landing hands off ?q= (typed text) or ?cui= (a picked
  // company); /firma pages link ?cui=&view=network. ?view=map|network opens
  // the board.
  const initDoneRef = useRef(false)
  useEffect(() => {
    if (initDoneRef.current) return
    initDoneRef.current = true
    captureProKeyFromUrl()
    const params = new URLSearchParams(window.location.search)
    const cui = params.get('cui')
    const q = params.get('q')
    const view = params.get('view')
    const validCui = cui && isPublicCui(cui) ? Number(cui) : null
    // 'map' is the retired map view: an old link opens the graph.
    if (view === 'map' || view === 'network') {
      go({ screen: 'network', cui: validCui ?? undefined }, { replace: true })
      if (validCui) addCompanyToGraph(validCui)
      return
    }
    if (validCui) { openCompany(validCui, { replace: true }); return }
    if (q && q.trim()) {
      const t = q.trim()
      if (/^\d+$/.test(t)) { openCompany(t, { replace: true }); return }
      setSearchQuery(t); setLastQuery(t)
      go({ screen: 'results', q: t }, { replace: true })
      runSearch(t)
      return
    }
    go({ screen: 'home' }, { replace: true })
  }, [])

  useEffect(() => {
    const onPop = (e) => {
      const st = e.state?.inv
      if (st) { applyNavRef.current(st); return }
      const params = new URLSearchParams(window.location.search)
      const cui = params.get('cui')
      const q = params.get('q')
      const view = params.get('view')
      if (view === 'map' || view === 'network') applyNavRef.current({ screen: 'network' })
      else if (cui && isPublicCui(cui)) applyNavRef.current({ screen: 'company', cui: Number(cui) })
      else if (q) applyNavRef.current({ screen: 'results', q })
      else applyNavRef.current({ screen: 'home' })
    }
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [])

  const confirmReset = () => {
    if (nodes.length > 0 && !window.confirm('Ștergi graful curent? Investigația salvată local se pierde.')) return
    resetInvestigation()
  }
  const autoLayout = () => {
    const layouted = getLayoutedElements(nodes, edges)
    setNodes(layouted.nodes)
    setEdges(layouted.edges)
    setTimeout(() => reactFlow.fitView({ padding: 0.2, duration: 800 }), 100)
  }
  const onDeepScan = () => {
    if (isScanning) { stopScan(); return }
    if (nodes.length === 0) return
    if (isPro) { deepScan(); return }
    initManualScan()
  }
  const onNextStep = () => { if (manualScanActive) nextManualStep(); else initManualScan() }
  const onAuto = () => {
    if (!isPro) { openAccountDialog('upgrade'); return }
    if (manualScanActive) continueAutomatic(); else deepScan()
  }

  const companyCount = nodes.filter(n => n.type === 'company').length
  const personCount = nodes.filter(n => n.type === 'person').length
  const connectionCount = edges.length
  const riskPersons = nodes.filter(n => n.type === 'person' && (n.data.connectedCompanies?.length || 0) >= 3)

  const graphName = nodes.find(n => n.type === 'company')?.data?.name || nodes[0]?.data?.name || ''
  const crumbs = screen === 'results' ? [{ label: 'Investigație', onClick: () => go({ screen: 'home' }) }, { label: `„${lastQuery}”` }]
    : screen === 'company' ? [...(lastQuery ? [{ label: `„${lastQuery}”`, onClick: () => submitSearch(lastQuery) }] : []), { label: cardState?.data?.name || '...' }]
      : screen === 'person' ? [...(lastQuery ? [{ label: `„${lastQuery}”`, onClick: () => submitSearch(lastQuery) }] : []), { label: personState?.name || '...' }]
        : []
  const graphView = <GraphPanel nodes={styledNodes} edges={styledEdges} onNodesChange={onNodesChange} onEdgesChange={onEdgesChange}
                  onConnect={onConnect} onNodeClick={onNodeClick} onPaneClick={onPaneClick} nodeTypes={nodeTypes} edgeTypes={edgeTypes}
                  loadingCui={loadingCui} throttled={throttled} highlightedPath={highlightedPath} onDismissPath={() => setHighlightedPath(null)} />

  return (
    <PortalContainer.Provider value={portalEl ?? undefined}>
    <div ref={rootRef} className="lp inv" suppressHydrationWarning>
      <script dangerouslySetInnerHTML={{ __html: SITE_THEME_BOOT }} />
      <div ref={setPortalEl} className="inv-portals" />
      <SiteHeader tag="INVESTIGAȚIE" onHome={() => go({ screen: 'home' })} themeMode={themeMode} onThemeChange={changeTheme} />

      {(screen === 'results' || screen === 'company' || screen === 'person') && (
        <div className="lp-nav inv-subbar">
          <div className="inv-wrap inv-subbar-in">
            <SearchBox compact value={searchQuery} onChange={setSearchQuery} onSubmit={submitSearch} />
            <div className="inv-crumbs inv-only-d" aria-label="Unde ești">
              {crumbs.map((c, i) => (
                <span key={i} className="flex min-w-0 items-center gap-1.5">
                  {i > 0 && <span aria-hidden="true" style={{ color: 'var(--lp-sep)' }}>/</span>}
                  {c.onClick ? <button type="button" onClick={c.onClick}>{c.label}</button> : <span className="cur">{c.label}</span>}
                </span>
              ))}
            </div>
          </div>
        </div>
      )}

      <main>
        {screen === 'home' && (
          <SearchHome query={searchQuery} setQuery={setSearchQuery} onSearch={submitSearch} isPro={isPro}
            onOpenCompany={openCompany} onImport={openImport}
            graphName={graphName} graphSize={nodes.length} onContinue={continueInvestigation} />
        )}
        {screen === 'results' && peopleLocked && !isSearching && (
          <div className="inv-wrap">
            <div className="lp-glass inv-card inv-empty">
              Căutarea după numele unei persoane este inclusă în Pro.{' '}
              <button type="button" className="underline" onClick={() => openAccountDialog('upgrade')}>Vezi Pro</button>
            </div>
          </div>
        )}
        {screen === 'results' && (
          <ResultsList query={lastQuery} personResults={personResults} searchResults={searchResults} isSearching={isSearching}
            throttled={searchThrottled} failed={searchFailed}
            activeOnly={activeOnly} setActiveOnly={setActiveOnly} onOpenPerson={openPerson} onOpenCompany={openCompany}
            onShowAdvanced={() => { go({ screen: 'home' }); setTimeout(() => document.getElementById('explorare')?.scrollIntoView({ block: 'center' }), 60) }} />
        )}
        {screen === 'company' && (
          <CompanyCard state={cardState} onRetry={() => cardState && loadCompanyCard(cardState.cui)}
            onNetwork={() => cardState?.data && openNetworkForCompany(cardState.data)}
            onOpenPerson={openPerson} isPro={isPro}
            vies={cardState?.data ? viesCache[cardState.data.cui] : null}
            sanctions={cardState?.data ? sanctionsCache[cardState.data.name] : null}
            onCheckSanctions={checkSanctionsFor}
            riskAnalysis={riskAnalysis} loadingRisk={loadingRisk} onRunRisk={() => cardState?.data && analyzeRisk(cardState.data.cui)} />
        )}
        {screen === 'person' && (
          <PersonCard state={personState} activeOnly={activeOnly} setActiveOnly={setActiveOnly}
            onOpenCompany={openCompany} onChoose={openPerson} onNetwork={(shown) => personState?.data && openNetworkForPerson(personState.data, shown)}
            expanding={!!expandingPerson} isPro={isPro}
            sanctions={personState?.data ? sanctionsCache[personState.data.name] : null}
            onCheckSanctions={checkSanctionsFor} />
        )}
        {screen === 'network' && (
          <div className="inv-net">
            <NetworkBar
              title={backCard?.label || graphName}
              onBack={backToCard} backLabel={backCard ? 'Înapoi la fișă' : 'Căutare'}
              counts={{ companies: companyCount, persons: personCount, links: connectionCount, risk: riskPersons.length }}
              isPro={isPro} isScanning={isScanning} manualScanActive={manualScanActive} manualStepBusy={manualStepBusy}
              hasNodes={nodes.length > 0} skipProxies={skipProxies} setSkipProxies={setSkipProxies}
              onDeepScan={onDeepScan} onNextStep={onNextStep} onAuto={onAuto} onLayout={autoLayout} onTop={() => setTopOpen(true)}
              nodes={nodes} selectedNode={selectedNode} onFindPath={onFindPath}
              onExport={exportJson} onImport={openImport} onReset={confirmReset} />
            <div className="inv-net-body">
              {expandingPerson && (
                <div className="inv-canvas-pill">
                  <Loader2 size={13} className="animate-spin" /> Se încarcă firmele lui {expandingPerson}...{throttled && ' Limita de cereri pe minut e atinsă, reiau în curând.'}
                </div>
              )}
              {!expandingPerson && personNote && <div className="inv-canvas-pill" role="status">{personNote}</div>}
              {!isMobile ? (
                <PanelGroup direction="horizontal" autoSaveId="paianjen-v3">
                  <Panel defaultSize={selectedNode ? 74 : 100} minSize={40}>
                    {graphView}
                  </Panel>
                  {selectedNode && (
                    <>
                      <PanelResizeHandle className="inv-resize" />
                      <Panel defaultSize={26} minSize={18} maxSize={45}>
                        <div className="inv-inspector">
                          <RightPanelContent selectedNode={selectedNode} selectedCompanyData={selectedCompanyData}
                setSelectedNodeId={setSelectedNodeId} deleteNode={deleteNode} expandPerson={expandPerson}
                expandCompany={expandCompany} expandCapped={expandCapped(selectedNode)} linkCount={nodeDegrees.get(selectedNode.id) || 0}
                addCompanyToGraph={addCompanyToGraph} loadingCui={loadingCui} setLoadingCui={setLoadingCui}
                riskAnalysis={riskAnalysis} analyzeRisk={analyzeRisk} loadingRisk={loadingRisk}
                financials={financials} loadFinancials={loadFinancials} loadingFinancials={loadingFinancials}
                checkSanctions={checkSanctions} checkingSanctions={checkingSanctions} sanctionsCache={sanctionsCache} viesCache={viesCache}
                companyCache={companyCache} allNodes={nodes} onFindPath={onFindPath} pathDropdownOpen={pathDropdownOpen} setPathDropdownOpen={setPathDropdownOpen}
                onOpenCard={openCardForNode} />
                        </div>
                      </Panel>
                    </>
                  )}
                </PanelGroup>
              ) : (
                <div className="inv-net-graph">{graphView}</div>
              )}
              {isMobile && selectedNode && (
                <div className="inv-sheet" role="dialog" aria-label="Detaliile nodului">
                  <span className="grab" aria-hidden="true" />
                  <RightPanelContent selectedNode={selectedNode} selectedCompanyData={selectedCompanyData}
                setSelectedNodeId={setSelectedNodeId} deleteNode={deleteNode} expandPerson={expandPerson}
                expandCompany={expandCompany} expandCapped={expandCapped(selectedNode)} linkCount={nodeDegrees.get(selectedNode.id) || 0}
                addCompanyToGraph={addCompanyToGraph} loadingCui={loadingCui} setLoadingCui={setLoadingCui}
                riskAnalysis={riskAnalysis} analyzeRisk={analyzeRisk} loadingRisk={loadingRisk}
                financials={financials} loadFinancials={loadFinancials} loadingFinancials={loadingFinancials}
                checkSanctions={checkSanctions} checkingSanctions={checkingSanctions} sanctionsCache={sanctionsCache} viesCache={viesCache}
                companyCache={companyCache} allNodes={nodes} onFindPath={onFindPath} pathDropdownOpen={pathDropdownOpen} setPathDropdownOpen={setPathDropdownOpen}
                onOpenCard={openCardForNode} />
                </div>
              )}
            </div>
          {scanLog.length > 0 && (
            <div className="inv-scanlog">
              <div className="head" onClick={() => setShowScanPanel(prev => !prev)}>
                <div className="l">
                  <SpiderWebIcon size={14} className={(isScanning || manualStepBusy) ? 'scan-pulse' : ''} />
                  <span className="t">Deep Scan{manualScanActive ? ' (manual)' : ''}</span>
                  {scanProgress && <span className="p">Nivel {scanProgress.depth} | {scanProgress.personsDone}/{scanProgress.personsTotal} persoane | {scanProgress.companiesFound || 0} firme noi{scanPaused ? ' | în pauză' : throttled ? ' | aștept limita de cereri' : ''}</span>}
                </div>
                <div className="r">
                  {manualScanActive && (
                    <>
                      <button type="button" className="lp-btn inv-btn xs" onClick={(e) => { e.stopPropagation(); nextManualStep() }} disabled={manualStepBusy}>
                        {manualStepBusy ? <Loader2 size={11} className="animate-spin" /> : <SkipForward size={11} />} Următor
                      </button>
                      {isPro && (
                        <button type="button" className="lp-btn inv-btn xs" onClick={(e) => { e.stopPropagation(); continueAutomatic() }} disabled={manualStepBusy}>
                          <Play size={11} /> Automat
                        </button>
                      )}
                      <button type="button" className="lp-btn-outline inv-btn xs" onClick={(e) => { e.stopPropagation(); setManualScanActive(false); scanQueueRef.current = []; stopScan() }}>
                        <X size={11} /> Oprește
                      </button>
                    </>
                  )}
                  {scanPaused && (
                    <button type="button" className="lp-btn inv-btn xs" onClick={(e) => { e.stopPropagation(); resumeScan() }}>
                      <Play size={11} /> Continuă
                    </button>
                  )}
                  {isScanning && <button type="button" className="lp-btn-outline inv-btn xs" onClick={(e) => { e.stopPropagation(); stopScan() }}><X size={11} /> Oprește</button>}
                  {showScanPanel ? <ChevronDown size={14} /> : <ChevronUp size={14} />}
                </div>
              </div>
              {showScanPanel && (
                <ScrollArea className="h-36 inv-scanlog-body">
                  <div className="lines">
                    {scanLog.map((msg, i) => (
                      <div key={i} className={msg.includes('COMPLET') || msg.includes('OPRIT') ? 'ok' : msg.includes('firme noi') || msg.includes('>>') ? 'hi' : ''}>{msg}</div>
                    ))}
                    {isScanning && !scanPaused && <div className="hi scan-pulse">Scanare în curs...</div>}
                    {scanPaused && <div className="hi">În pauză. Apasă &quot;Continuă&quot; pentru restul pânzei sau &quot;Oprește&quot; ca să rămâi aici.</div>}
                    {manualScanActive && !manualStepBusy && <div>Apasă &quot;Următor&quot; pentru pasul următor...</div>}
                  </div>
                </ScrollArea>
              )}
            </div>
          )}

          </div>
        )}
      </main>

      <input ref={fileInputRef} type="file" accept=".json" className="hidden" onChange={importJson} />
      <TopConnectionsDialog open={topOpen} setOpen={setTopOpen} topNodes={topNodes}
        setSelectedNodeId={setSelectedNodeId} heatMode={heatMode} setHeatMode={setHeatMode} />

      {/* Scan Summary Dialog */}
      <Dialog open={!!scanSummary} onOpenChange={(open) => { if (!open) setScanSummary(null) }}>
        <DialogContent className="bg-[var(--bg-panel)] border-hair text-slate-200 max-w-lg">
          <DialogHeader>
            <DialogTitle className="font-serif text-lg font-medium text-slate-100 flex items-center gap-2">
              <SpiderWebIcon size={18} /> Rezultatele scanării
            </DialogTitle>
          </DialogHeader>
          {scanSummary && (
            <div className="space-y-4 text-[12px]">
              {/* Stats grid */}
              <div className="grid grid-cols-3 gap-2">
                <div className="p-3 rounded-lg bg-slate-900/60 border border-slate-800/40 text-center">
                  <div className="font-serif text-2xl font-medium text-gold">{scanSummary.totalCompanies}</div>
                  <div className="text-[10px] text-slate-500 mt-0.5">Firme</div>
                </div>
                <div className="p-3 rounded-lg bg-slate-900/60 border border-slate-800/40 text-center">
                  <div className="text-xl font-bold text-slate-200">{scanSummary.totalPersons}</div>
                  <div className="text-[10px] text-slate-500 mt-0.5">Persoane</div>
                </div>
                <div className="p-3 rounded-lg bg-slate-900/60 border border-slate-800/40 text-center">
                  <div className="text-xl font-bold text-blue-400">{scanSummary.totalConnections}</div>
                  <div className="text-[10px] text-slate-500 mt-0.5">Conexiuni</div>
                </div>
              </div>

              {/* Scan details */}
              <div className="p-3 rounded-lg bg-slate-900/40 border border-slate-800/40 space-y-1.5">
                <div className="flex justify-between"><span className="text-slate-500">Firme noi descoperite</span><span className="text-emerald-400 font-semibold">+{scanSummary.newCompanies}</span></div>
                <div className="flex justify-between"><span className="text-slate-500">Persoane scanate</span><span className="text-slate-300">{scanSummary.personsScanned}</span></div>
                <div className="flex justify-between"><span className="text-slate-500">Adâncime rețea</span><span className="text-slate-300">{scanSummary.depthReached} nivel{scanSummary.depthReached > 1 ? 'e' : ''}</span></div>
                {scanSummary.proxiesSkipped > 0 && (
                  <div className="flex justify-between"><span className="text-slate-500">Firme sărite (reprezentant sau lichidator)</span><span className="text-slate-300">{scanSummary.proxiesSkipped}</span></div>
                )}
                {scanSummary.beyondFree > 0 && (
                  <div className="flex justify-between"><span className="text-slate-500">Persoane dincolo de cele {FREE_SCAN_LEVELS} niveluri gratuite</span><span className="text-slate-300">{scanSummary.beyondFree}</span></div>
                )}
                {scanSummary.orphansRemoved > 0 && (
                  <div className="flex justify-between"><span className="text-slate-500">Noduri orfane eliminate</span><span className="text-slate-300">{scanSummary.orphansRemoved}</span></div>
                )}
              </div>

              {/* Inactive companies */}
              {scanSummary.inactive.length > 0 && (
                <div className="p-3 rounded-lg bg-orange-500/5 border border-orange-500/20">
                  <h4 className="text-[11px] font-semibold text-orange-400 mb-2">Firme inactive / radiate ({scanSummary.inactive.length})</h4>
                  <div className="space-y-1">
                    {scanSummary.inactive.slice(0, 5).map((c, i) => (
                      <div key={i} className="flex items-center justify-between text-[10px]">
                        <span className="text-slate-400 line-clamp-1">{c.data.name}</span>
                        <span className="text-orange-400/70 shrink-0 ml-2">{c.data.statusLabel}</span>
                      </div>
                    ))}
                    {scanSummary.inactive.length > 5 && <div className="text-[10px] text-slate-600">...și încă {scanSummary.inactive.length - 5}</div>}
                  </div>
                </div>
              )}

              {/* Key persons */}
              {scanSummary.keyPersons.length > 0 && (
                <div className="p-3 rounded-lg bg-slate-900/40 border border-slate-800/40">
                  <h4 className="text-[11px] font-semibold text-slate-400 mb-2">Persoane cheie</h4>
                  <div className="space-y-1">
                    {scanSummary.keyPersons.map((p, i) => (
                      <div key={i} className="flex items-center justify-between text-[10px]">
                        <span className="text-slate-400">{p.name}</span>
                        <span className="text-slate-500 shrink-0 ml-2">{p.count} firme</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </DialogContent>
      </Dialog>

      {/* Feedback Button + Panel. Hidden while a phone shows node details,
          where it would cover the bottom sheet's buttons. */}
      {!(isMobile && screen === 'network' && selectedNode) && <div className="fixed right-4 bottom-4 z-50">
        {!showFeedback ? (
          <button
            onClick={() => setShowFeedback(true)}
            className="inv-fb-pill lp-glass"
          >
            <MessageSquarePlus size={16} aria-hidden="true" />
            <span>Feedback</span>
          </button>
        ) : (
          <div className="inv-fb-panel">
            <button onClick={() => { setShowFeedback(false); setFbStatus(null) }} className="inv-fb-close" aria-label="Închide">
              <X size={14} />
            </button>
            <div className="flex items-center gap-2 mb-3">
              <MessageSquarePlus size={16} className="inv-fb-ic" aria-hidden="true" />
              <span className="inv-fb-title">Trimite feedback</span>
              <a href="/cereri" className="inv-fb-link">Vezi cererile</a>
            </div>
            {fbStatus === 'success' ? (
              <div className="inv-fb-ok">
                <CheckCircle2 size={14} />
                {fbMessage}
              </div>
            ) : (
              <form onSubmit={async (e) => {
                e.preventDefault()
                if (!fbTitle.trim()) return
                setFbStatus('loading')
                try {
                  await submitRequest({ type: fbType, title: fbTitle, description: fbDesc, email: fbEmail })
                  setFbStatus('success')
                  setFbMessage('Mulțumim! Te ducem la pagina cererilor...')
                  setTimeout(() => { window.location.href = '/cereri?trimis=1' }, 1200)
                } catch (err) { setFbStatus('error'); setFbMessage(err.message || 'Eroare de conexiune') }
              }} className="space-y-2">
                {/* Type selector */}
                <div className="flex gap-1">
                  {[
                    { value: 'bug', icon: Bug, label: 'Bug' },
                    { value: 'feature', icon: Sparkles, label: 'Feature' },
                    { value: 'idee', icon: Lightbulb, label: 'Idee' },
                  ].map(t => (
                    <button
                      key={t.value}
                      type="button"
                      onClick={() => setFbType(t.value)}
                      className={`inv-fb-type${fbType === t.value ? ' on' : ''}`}
                      aria-pressed={fbType === t.value}
                    >
                      <t.icon size={11} />
                      {t.label}
                    </button>
                  ))}
                </div>
                {/* Title */}
                <input
                  type="text"
                  placeholder="Titlu scurt..."
                  value={fbTitle}
                  onChange={e => setFbTitle(e.target.value)}
                  required
                  className="inv-fb-field"
                />
                {/* Description */}
                <textarea
                  placeholder="Descrie pe scurt (opțional)..."
                  value={fbDesc}
                  onChange={e => setFbDesc(e.target.value)}
                  rows={3}
                  className="inv-fb-field" style={{ resize: 'none' }}
                />
                {/* Email, so we can tell them when it ships */}
                <input
                  type="email"
                  placeholder="Email, dacă vrei să te anunțăm când e gata (opțional)"
                  value={fbEmail}
                  onChange={e => setFbEmail(e.target.value)}
                  className="inv-fb-field"
                />
                <div className="flex items-center justify-between">
                  {fbStatus === 'error' && <p className="inv-fb-err">{fbMessage}</p>}
                  <button type="submit" disabled={fbStatus === 'loading'} className="lp-btn inv-btn xs" style={{ marginLeft: 'auto' }}>
                    {fbStatus === 'loading' ? <Loader2 size={12} className="animate-spin" /> : 'Trimite'}
                  </button>
                </div>
              </form>
            )}
          </div>
        )}
      </div>}

      <AccountDialog />

      {/* Free-account gate after the free company views */}
      <EmailGate
        open={gateOpen}
        freeViews={FREE_COMPANY_VIEWS}
        onDismiss={() => setGateOpen(false)}
        onUnlock={(email) => {
          try {
            localStorage.setItem(GATE_EMAIL_KEY, email)
            localStorage.setItem('paianjenul_sub_done', '1')
          } catch {}
          setGateOpen(false)
          const pending = pendingGateCuiRef.current
          pendingGateCuiRef.current = null
          if (pending?.mode === 'card') openCompany(pending.cui, pending.opts)
          else if (pending) addCompanyToGraph(pending.cui, pending.sourcePersonId)
        }}
      />
    </div>
    </PortalContainer.Provider>
  )
}

function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <TooltipProvider delayDuration={300}>
        <ReactFlowProvider>
          <InvestigationBoard />
        </ReactFlowProvider>
      </TooltipProvider>
    </QueryClientProvider>
  )
}

export default App
