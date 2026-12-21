// Landing theme (task 747): 'auto' follows the visitor's local hour (light
// 07:00 to 19:59, dark otherwise); 'light' and 'dark' are explicit picks
// remembered in localStorage. Its own key and attribute, so it never touches
// the platform's html[data-theme] / 'paianjen-theme'.
export const THEME_KEY = 'pj-landing-theme'
export const LANG_KEY = 'pj-lang'

export function themeForHour(hour) {
  return hour >= 7 && hour < 20 ? 'light' : 'dark'
}

export function resolveTheme(mode) {
  return mode === 'light' || mode === 'dark' ? mode : themeForHour(new Date().getHours())
}

export function readStored(key) {
  try { return localStorage.getItem(key) } catch { return null }
}

export function writeStored(key, value) {
  try { localStorage.setItem(key, value) } catch {}
}

// Runs as the first child of the landing root, before anything paints, so a
// dark-hour visitor never sees a light frame (or the reverse).
export const THEME_BOOT_SCRIPT = `(function(){var m;try{m=localStorage.getItem('${THEME_KEY}')}catch(e){}if(m!=='light'&&m!=='dark'){var h=new Date().getHours();m=h>=7&&h<20?'light':'dark'}var s=document.currentScript;if(s&&s.parentElement)s.parentElement.setAttribute('data-lp-theme',m)})();`

// Pages beyond the landing (/investigate, /cont, /firma) also mirror the
// theme onto html[data-theme]: Radix portals and graph nodes render outside
// .lp and read only that attribute.
export const SITE_THEME_BOOT = `(function(){var m;try{m=localStorage.getItem('${THEME_KEY}')}catch(e){}if(m!=='light'&&m!=='dark'){var h=new Date().getHours();m=h>=7&&h<20?'light':'dark'}var s=document.currentScript;if(s&&s.parentElement)s.parentElement.setAttribute('data-lp-theme',m);document.documentElement.setAttribute('data-theme',m==='light'?'light':'')})();`
