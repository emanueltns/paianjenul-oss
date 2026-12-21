// MCP over Streamable HTTP, hand-rolled (no SDK: it needs zod 4 and this
// app runs zod 3). Dual-era per the 2026-07-28 spec: a request carrying the
// modern per-request `_meta` is served statelessly with header validation;
// an `initialize` request selects legacy semantics (2025-03-26 to
// 2025-11-25). Neither era gets a session: none is minted or echoed.
//
// handle() is pure over (headers, body text, user) so the verify script can
// drive it without HTTP; app/mcp/route.js only authenticates and wraps it.
const lookup = require('./lookup')

const MODERN = ['2026-07-28']
const LEGACY = ['2025-11-25', '2025-06-18', '2025-03-26']
const SERVER_INFO = { name: 'paianjenul', title: 'Paianjenul', version: '1.0.0' }
const INSTRUCTIONS = [
  'Paianjenul answers questions about Romanian companies from the national trade register (ONRC) and the financial statements filed with ANAF.',
  'Use it when the user asks about a Romanian company or the people who run one: checking a supplier, client or partner before a contract or payment (verificare firmă, due diligence, KYB), who runs a firm, which firms a person runs, turnover and profit, VAT registration, whether ANAF declared it inactive, whether it is risky to work with, court cases, public contracts or sanctions, and when the user asks about an NGO (ONG): an association, foundation, federation or union.',
  'Use search_companies to turn a name into a CUI, then get_company for the registry profile and get_financials for yearly figures. get_court_cases lists the lawsuits and insolvency cases a firm is party to (portal.just.ro). Use get_risk_analysis when the user asks whether a firm is risky, safe to work with, likely to pay, or close to insolvency: it answers a risk level with the reasons, from the register, ANAF, the courts portal and the latest balance sheet compared with firms in the same field. get_public_contracts lists the public procurement contracts a firm won (SEAP) and its biggest public clients. check_vat says whether a firm is a VAT payer (ANAF; Pro adds the live EU VIES check) and whether ANAF declared it fiscally inactive; check_sanctions screens a company and its administrators against the EU, UN and US lists; get_connections lists the other firms its administrators run; search_person lists the firms where a named person is an administrator; get_satellite_view (Pro) shows the office locality from above; list_companies (Pro) lists every live firm in a county authorised for a CAEN code, micro firms included; get_person_portfolio (Pro) totals the latest figures of every company a person runs. search_ngos searches NGOs, which are kept apart from companies: by name, CUI or county, with the register state, purpose and the yearly income they filed.',
  `Plans: the free plan covers ${lookup.FREE_DAILY} distinct companies per Romanian day for company tools (the same company again the same day is free), and each person search or name screening counts once; company search and VAT checks do not count. Pro covers ${lookup.PRO_DAILY} a day. advanced_search, list_companies, get_person_portfolio and get_satellite_view are Pro only; the rows advanced_search and list_companies return share a monthly budget with the site's Excel export, so ask for the rows the user needs, not every page.`,
  'When a tool says the allowance is used up or Pro is required, tell the user plainly and give the plans page link from the message. Do not retry.',
  'Answer in the user\'s language and cite paianjenul.ro as the source.',
].join(' ')

const toolList = async () => (await lookup.activeTools()).map(t => ({
  name: t.name,
  title: t.title,
  description: t.description,
  inputSchema: t.inputSchema,
  annotations: {
    title: t.title,
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: t.name === 'check_vat' || t.name === 'get_satellite_view',
  },
  securitySchemes: [{ type: 'oauth2', scopes: ['lookup'] }],
}))

const json = (status, body) => ({ status, body })
const rpcError = (status, id, code, message, data) =>
  json(status, { jsonrpc: '2.0', id: id ?? null, error: { code, message, ...(data ? { data } : {}) } })

// `=?base64?...?=` sentinel from the 2026-07-28 header encoding rules.
function decodeHeader(v) {
  if (typeof v !== 'string') return v
  const m = v.match(/^=\?base64\?([A-Za-z0-9+/=]*)\?=$/)
  return m ? Buffer.from(m[1], 'base64').toString('utf8') : v
}

function toolResult(out) {
  const structured = out.ok
    ? (Array.isArray(out.data) ? { results: out.data } : out.data)
    : { error: out.code }
  return {
    content: [{ type: 'text', text: out.text }, ...(out.images || []).map(i => ({ type: 'image', data: i.data, mimeType: i.mimeType }))],
    structuredContent: structured,
    isError: !out.ok,
  }
}

// headers: a function (name) => value, lower-case names.
async function handle({ header, bodyText, db, user }) {
  let msg
  try { msg = JSON.parse(bodyText) } catch { return rpcError(400, null, -32700, 'Parse error') }
  if (Array.isArray(msg)) return rpcError(400, null, -32600, 'Batch requests are not supported')
  if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return rpcError(400, msg?.id, -32600, 'Invalid Request')

  const id = msg.id
  const isNotification = !Object.prototype.hasOwnProperty.call(msg, 'id')
  const params = msg.params && typeof msg.params === 'object' ? msg.params : {}

  if (msg.method === 'initialize') {
    const requested = params.protocolVersion
    const version = LEGACY.includes(requested) ? requested : LEGACY[0]
    return json(200, {
      jsonrpc: '2.0', id,
      result: { protocolVersion: version, capabilities: { tools: { listChanged: false } }, serverInfo: SERVER_INFO, instructions: INSTRUCTIONS },
    })
  }

  const headerVersion = header('mcp-protocol-version')
  const metaVersion = params._meta?.['io.modelcontextprotocol/protocolVersion']
  const modern = metaVersion !== undefined || (headerVersion && !LEGACY.includes(headerVersion))

  if (modern) {
    if (!headerVersion || headerVersion !== metaVersion) {
      return rpcError(400, id, -32020, `Header mismatch: MCP-Protocol-Version '${headerVersion || ''}' does not match _meta '${metaVersion || ''}'`)
    }
    if (!MODERN.includes(metaVersion)) {
      return rpcError(400, id, -32022, 'Unsupported protocol version', { supported: [...MODERN, ...LEGACY], requested: metaVersion })
    }
    if (header('mcp-method') !== msg.method) {
      return rpcError(400, id, -32020, `Header mismatch: Mcp-Method '${header('mcp-method') || ''}' does not match body '${msg.method}'`)
    }
    if (['tools/call', 'resources/read', 'prompts/get'].includes(msg.method)) {
      const bodyName = msg.method === 'resources/read' ? params.uri : params.name
      if (decodeHeader(header('mcp-name')) !== bodyName) {
        return rpcError(400, id, -32020, 'Header mismatch: Mcp-Name does not match the request body')
      }
    }
  }

  if (isNotification) return { status: 202, body: null }

  const done = result => json(200, { jsonrpc: '2.0', id, result: modern ? { resultType: 'complete', ...result } : result })

  switch (msg.method) {
    case 'server/discover':
      return done({
        supportedVersions: [...MODERN, ...LEGACY],
        capabilities: { tools: { listChanged: false } },
        _meta: { 'io.modelcontextprotocol/serverInfo': SERVER_INFO },
        instructions: INSTRUCTIONS,
        ttlMs: 3600_000,
        cacheScope: 'public',
      })
    case 'ping':
      return done({})
    case 'tools/list': {
      // 2026-07-28 caching: list results MUST carry ttlMs and cacheScope, and
      // Claude Code rejects the list without them. The list is the same for
      // every user, so it is public. A client may keep a switched-off tool
      // for that hour; run() still refuses it.
      const tools = await toolList()
      return done(modern ? { tools, ttlMs: 3600_000, cacheScope: 'public' } : { tools })
    }
    case 'tools/call': {
      if (typeof params.name !== 'string') return rpcError(modern ? 400 : 200, id, -32602, 'Invalid params: name required')
      if (!lookup.TOOLS.some(t => t.name === params.name)) return rpcError(modern ? 400 : 200, id, -32602, `Unknown tool: ${params.name}`)
      const out = await lookup.run(db, user, params.name, params.arguments || {})
      return done(toolResult(out))
    }
    default:
      return rpcError(modern ? 404 : 200, id, -32601, `Method not found: ${msg.method}`)
  }
}

module.exports = { handle, toolList, MODERN, LEGACY }
