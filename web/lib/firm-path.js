// The public page path for a firm, /firma/<cui>-<SLUG>. Shared by the
// server (publicCompany) and the /investigate client card, so it may not
// require anything server-only.

// termene.ro style: upper-case ASCII, runs of anything else become one '-'.
function slugify(name) {
  return (name || '')
    .normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80)
    .replace(/-+$/, '')
}

function firmPath(cui, name) {
  const slug = slugify(name)
  return slug ? `/firma/${cui}-${slug}` : `/firma/${cui}`
}

module.exports = { slugify, firmPath }
