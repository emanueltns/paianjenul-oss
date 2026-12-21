// Transactional email for accounts and watchlist alerts, sent through Resend.
//
// Two rules the rest of the code relies on: a missing RESEND_API_KEY is a
// no-send that returns false rather than a throw (an outage on our side must
// never fail a sign-in request or the whole monthly sweep), and every template
// returns `{ subject, html, text }` so the callers can render without sending.
//
// The frame reuses the landing palette exactly as scripts/paianjenul-mail.js
// does, with the rgba tints pre-blended because several mail clients drop
// alpha colours.
const SITE = process.env.NEXT_PUBLIC_BASE_URL || 'https://www.paianjenul.ro'

const C = {
  page: '#0B0E15',
  card: '#141927',
  border: '#262B38',
  ink: '#EAE5D8',
  dim: '#8C94A6',
  faint: '#5C6478',
  gold: '#C9A55C',
  goldInk: '#0B0E15',
  red: '#C0544A',
}
const SANS = "-apple-system, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif"
const SERIF = "Georgia, 'Times New Roman', serif"

function esc(s) {
  return String(s === null || s === undefined ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

function frame(title, bodyHtml, footerHtml) {
  return `<!doctype html><html lang="ro"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title></head>
<body style="margin:0;padding:0;background:${C.page};">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${C.page};padding:28px 12px;">
<tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:${C.card};border:1px solid ${C.border};border-radius:14px;">
<tr><td style="padding:28px 26px 8px;">
<div style="font:600 13px ${SANS};letter-spacing:.14em;text-transform:uppercase;color:${C.gold};">Paianjenul</div>
<h1 style="margin:10px 0 0;font:400 25px/1.25 ${SERIF};color:${C.ink};">${esc(title)}</h1>
</td></tr>
<tr><td style="padding:6px 26px 26px;">${bodyHtml}</td></tr>
</table>
<div style="max-width:560px;margin:16px auto 0;font:12px/1.6 ${SANS};color:${C.faint};text-align:center;">
${footerHtml}
</div>
</td></tr></table></body></html>`
}

function button(label, url) {
  return `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:22px 0 6px;"><tr>
<td style="border-radius:10px;background:${C.gold};">
<a href="${esc(url)}" style="display:inline-block;padding:13px 24px;font:600 15px ${SANS};color:${C.goldInk};text-decoration:none;">${esc(label)}</a>
</td></tr></table>`
}

function para(text) {
  return `<p style="margin:14px 0 0;font:15px/1.65 ${SANS};color:${C.dim};">${text}</p>`
}

// ── Templates ────────────────────────────────────────────────────────────

function buildSignInEmail({ url, expiresMinutes = 15 }) {
  const html = frame(
    'Intră în contul tău',
    para('Apasă butonul și ești conectat. Linkul funcționează o singură dată și expiră în ' +
      `<b style="color:${C.ink};">${expiresMinutes} minute</b>.`) +
    button('Intră în cont', url) +
    para(`Dacă nu ai cerut tu acest link, ignoră emailul: fără click, nu se întâmplă nimic.`),
    'Paianjenul · investigații pe date publice din registrul comerțului'
  )
  const text = `Intră în contul tău Paianjenul\n\n${url}\n\n` +
    `Linkul funcționează o singură dată și expiră în ${expiresMinutes} minute.\n` +
    `Dacă nu ai cerut tu acest link, ignoră emailul.`
  return { subject: 'Linkul tău de conectare la Paianjenul', html, text }
}

// The code variant of sign-in, for the assistant authorize page: a link
// would open in the mail app, often on another device, while the assistant
// waits for the redirect in the tab the user started from.
function buildSignInCodeEmail({ code, minutes = 10 }) {
  const html = frame(
    'Codul tău de conectare',
    para('Scrie acest cod în fereastra în care conectezi asistentul AI la Paianjenul:') +
    `<div style="margin:18px 0 6px;font:600 32px/1 ${SANS};letter-spacing:.3em;color:${C.gold};">${esc(code)}</div>` +
    para(`Codul expiră în <b style="color:${C.ink};">${minutes} minute</b>. Dacă nu ai cerut tu acest cod, ignoră emailul.`),
    'Paianjenul · investigații pe date publice din registrul comerțului'
  )
  const text = `Codul tău de conectare la Paianjenul: ${code}\n\n` +
    `Scrie-l în fereastra în care conectezi asistentul AI. Expiră în ${minutes} minute.\n` +
    `Dacă nu ai cerut tu acest cod, ignoră emailul.`
  return { subject: `${code} este codul tău Paianjenul`, html, text }
}

// One email per account per sweep, listing every company that moved. Sending
// one email per company would punish exactly the users who watch the most.
function buildWatchAlertEmail({ items, period, describeChange }) {
  const total = items.reduce((n, it) => n + it.changes.length, 0)
  const firmWord = items.length === 1 ? 'o firmă' : `${items.length} firme`

  let rows = ''
  for (const item of items) {
    const changeRows = item.changes.map(ch => {
      const colour = ch.severity === 'high' ? C.red : C.ink
      return `<tr>
<td style="padding:7px 0 0;font:13px ${SANS};color:${C.faint};white-space:nowrap;vertical-align:top;">${esc(ch.label)}</td>
<td style="padding:7px 0 0 14px;font:14px/1.5 ${SANS};color:${colour};">${esc(describeChange(ch))}</td>
</tr>`
    }).join('')
    rows += `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:20px 0 0;border-top:1px solid ${C.border};padding-top:4px;">
<tr><td colspan="2" style="padding:14px 0 0;font:600 16px ${SERIF};color:${C.ink};">${esc(item.name || 'CUI ' + item.cui)}</td></tr>
<tr><td colspan="2" style="font:12px ${SANS};color:${C.faint};">CUI ${esc(item.cui)}</td></tr>
${changeRows}
</table>`
  }

  const html = frame(
    `S-a mișcat ceva la ${firmWord}`,
    para(`Verificarea lunară pentru <b style="color:${C.ink};">${esc(period)}</b> a găsit ` +
      `<b style="color:${C.ink};">${total}</b> ${total === 1 ? 'schimbare' : 'schimbări'} ` +
      'față de luna trecută.') +
    rows +
    button('Vezi în Paianjenul', `${SITE}/cont`),
    `Primești acest email pentru că monitorizezi firmele de mai sus. ` +
    `Poți opri monitorizarea oricând din <a href="${SITE}/cont" style="color:${C.gold};">contul tău</a>.`
  )

  const text = [`S-a mișcat ceva la ${firmWord} (${period})`, ''].concat(
    items.map(item => [
      `${item.name || 'CUI ' + item.cui} (CUI ${item.cui})`,
      ...item.changes.map(ch => `  - ${ch.label}: ${describeChange(ch)}`),
      '',
    ].join('\n'))
  ).join('\n') + `\nVezi în Paianjenul: ${SITE}/cont`

  return {
    subject: `Paianjenul: ${total} ${total === 1 ? 'schimbare' : 'schimbări'} la firmele monitorizate`,
    html,
    text,
  }
}

// The confirmation goes to whatever address an anonymous visitor typed, so it
// carries nothing they wrote: a stranger cannot use the form to mail arbitrary
// text to a third party under our name.
function buildRequestReceivedEmail() {
  const url = `${SITE}/cereri`
  const html = frame(
    'Am primit cererea ta',
    para('Mulțumim! O citim, o verificăm și o publicăm pe pagina de cereri, unde vezi ' +
      'când intră în lucru și când e gata. Îți scriem din nou când e gata.') +
    button('Vezi cererile', url),
    'Paianjenul · investigații pe date publice din registrul comerțului'
  )
  const text = `Am primit cererea ta\n\nO citim, o verificăm și o publicăm pe pagina de cereri:\n${url}\n\n` +
    'Îți scriem din nou când e gata.'
  return { subject: 'Am primit cererea ta pentru Paianjenul', html, text }
}

// `title` is the public title the triage pass wrote, never the raw submission.
function buildRequestDoneEmail({ title }) {
  const url = `${SITE}/cereri`
  const html = frame(
    'Cererea ta e gata',
    para(`<b style="color:${C.ink};">${esc(title)}</b> este acum live pe paianjenul.ro. Mulțumim că ne-ai scris.`) +
    button('Vezi cererile', url),
    'Paianjenul · investigații pe date publice din registrul comerțului'
  )
  const text = `Cererea ta e gata\n\n${title} este acum live pe paianjenul.ro.\n\n${url}`
  return { subject: 'Cererea ta pentru Paianjenul e gata', html, text }
}

// Owner-only emails of the feedback agent (task 728). The request text is
// shown in full: the owner's click is what authorises an agent with tools to
// read it, so nothing it will read may be hidden from him.
function pre(text) {
  return `<pre style="margin:14px 0 0;padding:12px;border:1px solid ${C.border};border-radius:10px;white-space:pre-wrap;font:13px/1.55 ${SANS};color:${C.ink};">${esc(text)}</pre>`
}

function secondary(label, url) {
  return `<p style="margin:12px 0 0;font:14px ${SANS};"><a href="${esc(url)}" style="color:${C.dim};">${esc(label)}</a></p>`
}

function buildOwnerRequestEmail({ heading, body, goUrl, rejectUrl }) {
  const html = frame(
    heading,
    pre(body) +
    button('Pornește agentul', goUrl) +
    para('Agentul verifică dacă se poate face, construiește pe o previzualizare și îți scrie. Nimic nu ajunge live fără click-ul tău pe Publică.') +
    secondary('Respinge cererea', rejectUrl),
    'Email intern Paianjenul, doar pentru proprietar.'
  )
  const text = `${heading}\n\n${body}\n\nPornește agentul: ${goUrl}\nRespinge: ${rejectUrl}`
  return { subject: heading, html, text }
}

function buildAgentResultEmail({ title, summary, previewUrl, prUrl, mergeUrl, rejectUrl }) {
  const built = !!mergeUrl
  const html = frame(
    built ? `Gata de verificat: ${title}` : `Agentul s-a oprit: ${title}`,
    pre(summary) +
    (previewUrl ? button('Deschide previzualizarea', previewUrl) : '') +
    (prUrl ? secondary('Vezi modificarea pe GitHub', prUrl) : '') +
    (built ? button('Publică pe paianjenul.ro', mergeUrl) : '') +
    secondary('Respinge cererea', rejectUrl),
    'Email intern Paianjenul, doar pentru proprietar.'
  )
  const text = [`${title}`, '', summary, '', previewUrl && `Previzualizare: ${previewUrl}`,
    prUrl && `PR: ${prUrl}`, mergeUrl && `Publică: ${mergeUrl}`, `Respinge: ${rejectUrl}`].filter(Boolean).join('\n')
  return { subject: built ? `Paianjenul: gata de verificat, ${title}` : `Paianjenul: agentul s-a oprit, ${title}`, html, text }
}

const whenFormat = new Intl.DateTimeFormat('ro-RO', { timeZone: 'Europe/Bucharest', dateStyle: 'long', timeStyle: 'short' })
const dayFormat = new Intl.DateTimeFormat('ro-RO', { timeZone: 'Europe/Bucharest', dateStyle: 'long' })
const money = (amount, currency) =>
  new Intl.NumberFormat('ro-RO', { style: 'currency', currency: String(currency || 'eur').toUpperCase() }).format((amount || 0) / 100)

// The acknowledgement of a withdrawal from the contract, on a durable medium:
// the statement as received, with the date and time it arrived (OUG 18/2026).
function buildWithdrawalReceivedEmail({ name, statement, at, paidAt, amount, currency }) {
  const when = whenFormat.format(at)
  const content = `${statement}\nNume: ${name}\nContract: abonamentul Paianjenul Pro, prima plată pe ${dayFormat.format(paidAt)}`
  const refund = amount
    ? `Abonamentul se anulează acum, iar prima plată, ${money(amount, currency)}, îți revine integral pe același card, în cel mult 14 zile.`
    : 'Abonamentul se anulează acum. Prima plată a fost zero, deci nu avem ce rambursa.'
  const html = frame(
    'Am primit retragerea ta din contract',
    para(`Am primit declarația ta de retragere pe ${esc(when)}, ora României:`) +
    pre(content) +
    para(esc(refund)),
    'Păstrează acest email: este confirmarea retragerii tale.'
  )
  const text = `Am primit declarația ta de retragere pe ${when}, ora României:\n\n${content}\n\n${refund}\n\n` +
    'Păstrează acest email: este confirmarea retragerii tale.'
  return { subject: 'Confirmare: te-ai retras din contractul Paianjenul Pro', html, text }
}

// The operator's copy. A stopped refund says so in the subject, because the
// 14 days to pay the money back run from the statement either way.
function buildWithdrawalOperatorEmail(row, outcome) {
  const lines = [
    `Primită: ${whenFormat.format(row.at)}`,
    `Nume: ${row.name}`,
    `Email: ${row.email}`,
    `Abonament: ${row.subscriptionId}`,
    `Prima factură: ${row.invoiceId}, ${money(row.amount, row.currency)}, plătită pe ${dayFormat.format(row.paidAt)}`,
    `Abonament în Stripe: ${outcome.subscription || 'neanulat'}`,
    `Rambursare: ${outcome.refund ? `${outcome.refund.status}${outcome.refund.id ? ` (${outcome.refund.id})` : ''}` : 'nefăcută'}`,
  ]
  if (outcome.failedAt) {
    lines.push('', `S-a oprit la: ${outcome.failedAt}. Termină manual în Stripe (anulare și rambursare integrală a primei plăți) în cel mult 14 zile de la primire.`)
  }
  const text = `Retragere din contract\n\n${lines.join('\n')}`
  return {
    subject: `Paianjenul: retragere din contract${outcome.failedAt ? ', de terminat manual' : ''}`,
    text,
    html: `<pre style="font-family:inherit;white-space:pre-wrap">${esc(text)}</pre>`,
  }
}

// ── Send ─────────────────────────────────────────────────────────────────

async function sendEmail(to, message) {
  const key = process.env.RESEND_API_KEY
  if (!key) {
    console.error('RESEND_API_KEY not set, email not sent to', to)
    return false
  }
  const from = process.env.EMAIL_FROM || 'Paianjenul <contact@paianjenul.ro>'
  const replyTo = process.env.EMAIL_REPLY_TO
  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from,
        to: [to],
        subject: message.subject,
        html: message.html,
        text: message.text,
        ...(replyTo ? { reply_to: replyTo } : {}),
      }),
    })
    if (!res.ok) {
      console.error('Resend send failed:', res.status, await res.text().catch(() => ''))
      return false
    }
    return true
  } catch (err) {
    console.error('Resend send failed:', err.message)
    return false
  }
}

module.exports = {
  sendEmail, buildSignInEmail, buildSignInCodeEmail, buildWatchAlertEmail, buildRequestReceivedEmail, buildRequestDoneEmail,
  buildOwnerRequestEmail, buildAgentResultEmail, buildWithdrawalReceivedEmail, buildWithdrawalOperatorEmail,
  esc,
}
