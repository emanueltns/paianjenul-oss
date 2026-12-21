// Who may open a saved investigation by id: 'owner' (read and change),
// 'read', or 'none', which the route answers exactly like a missing row.
//
// Rows saved before accounts existed have no ownerId. They hold the graph
// someone built, names of people included, behind a guessable-by-link id, so
// since the GDPR pass (report item B12) only the operator opens them, with
// the admin key, and nobody can change them.
function access(inv, owner, operator) {
  if (!inv) return 'none'
  if (inv.ownerId) return owner && inv.ownerId === owner.id ? 'owner' : 'none'
  return operator ? 'read' : 'none'
}

module.exports = { access }
