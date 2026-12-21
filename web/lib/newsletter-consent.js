// The newsletter consent wording, by the form that shows it. Shared by the
// forms (import), which render these exact strings, and /api/subscribe
// (require), which accepts only these, so the text stored with a subscriber
// is the text the person agreed to (GDPR Art. 7(1), report item B7).
//
// The email gate and the Teams form ask with a separate, unticked box. The
// landing newsletter form has no other purpose, so its button is the act of
// consent and the line under it is the text recorded.
const CONSENT_TEXT = {
  'email-gate': {
    ro: 'Vreau să primesc pe email noutăți despre Paianjenul. Mă pot dezabona oricând.',
  },
  landing: {
    ro: 'Apăsând „Abonează-mă” accepți să primești pe email noutăți despre Paianjenul. Te poți dezabona oricând, din orice email.',
    en: 'By pressing "Subscribe" you agree to receive emails about what is new on Paianjenul. You can unsubscribe at any time, from any email.',
  },
  'landing-teams': {
    ro: 'Vreau să primesc și noutăți despre Paianjenul pe email. Mă pot dezabona oricând.',
    en: 'Also send me emails about what is new on Paianjenul. I can unsubscribe at any time.',
  },
}

function consentText(source, lang = 'ro') {
  const texts = CONSENT_TEXT[source]
  return texts ? texts[lang] || texts.ro : null
}

// { at, text, source } when the request carries a consent this form really
// shows, otherwise null and nobody is subscribed.
function consentRecord({ source, newsletter, consentText: text } = {}, now = new Date()) {
  const texts = CONSENT_TEXT[source]
  if (newsletter !== true || !texts || !Object.values(texts).includes(text)) return null
  return { at: now, text, source }
}

module.exports = { CONSENT_TEXT, consentText, consentRecord }
