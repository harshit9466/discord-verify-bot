// ============================================================
// AUTO-VERIFY ROLE GUARD
//
// When a returning verified member rejoins, guildMemberAdd restores their roles with one
// roles.set(). Carl-bot's AutoRoles fires on the same join and writes the member's FULL role
// list from its own stale snapshot, so it can land after us and wipe every role we just set
// (seen for prof_jester in Desi sisters, Dec 18 2026: Carl-bot "Added Roles from AutoRoles"
// removed @Initiate and all saved self-roles a moment after VerifyBot added them).
//
// guildMemberAdd remembers the roles it restored here; guildMemberUpdate puts back any of them
// that disappear within the window. One restore per join, so a mod who removes a role on
// purpose afterwards is never fought.
// ============================================================

const WINDOW_MS = 60 * 1000;
const expected = new Map(); // `${guildId}:${userId}` → { roleIds, expiresAt }

function key(guildId, userId) {
  return `${guildId}:${userId}`;
}

function rememberRestoredRoles(guildId, userId, roleIds) {
  if (!roleIds?.length) return;
  const k = key(guildId, userId);
  expected.set(k, { roleIds: [...new Set(roleIds)], expiresAt: Date.now() + WINDOW_MS });
  setTimeout(() => {
    if (expected.get(k)?.expiresAt <= Date.now()) expected.delete(k);
  }, WINDOW_MS + 1000).unref();
}

// Returns the remembered role ids that the member no longer has, and clears the entry so the
// restore happens at most once. Returns [] when nothing is remembered, the window has passed,
// or nothing is missing (the entry is kept then, for a later overwrite inside the window).
function takeMissingRoles(guildId, userId, currentRoleIds) {
  const k = key(guildId, userId);
  const entry = expected.get(k);
  if (!entry) return [];
  if (entry.expiresAt <= Date.now()) {
    expected.delete(k);
    return [];
  }
  const missing = entry.roleIds.filter(id => !currentRoleIds.has(id));
  if (missing.length) expected.delete(k);
  return missing;
}

function forget(guildId, userId) {
  expected.delete(key(guildId, userId));
}

module.exports = { rememberRestoredRoles, takeMissingRoles, forget, WINDOW_MS };
