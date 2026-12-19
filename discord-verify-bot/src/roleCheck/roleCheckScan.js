// ============================================================
// ROLE CHECK — finds members whose roles don't match what the bot gave them
//
// Kinds of finding:
//   CORE     verified member without their verified role (Initiate / Traveler / NSFW Only)
//            or the base role. Usually another bot wiped them (Carl-bot AutoRoles, Dec 2026).
//   SELF     verified member who still has the verified role but lost saved self-roles.
//            The saved list is from verification time, so the member may have changed these
//            on purpose; mods decide.
//   UNVERIFIED  member who isn't verified yet but has lost @Unverified.
//   NO_SAVED    member marked verified with no saved role and no verified role. The bot
//            can't know what to give back, so these are only shown.
//
// Only roles the bot itself gave are known (saved role, base role, saved self-roles).
// A member holding any verified role is never given a different one: a mod may have
// changed their level on purpose.
// ============================================================

const roleCheckRepo = require('../db/roleCheckRepository');

const KIND_ORDER = { CORE: 0, UNVERIFIED: 1, SELF: 2, NO_SAVED: 3 };

// Discord rate-limits the gateway "request all members" call (opcode 8) per guild, so a rescan a
// few seconds after the last one failed with GatewayRateLimitError (Dec 19 2026). After one full
// fetch the member cache stays complete: the bot has the GuildMembers intent, joins/leaves/updates
// keep it current, and members are never swept. So reuse it for a while, and on a rate limit wait
// the time Discord asks for and try again.
const FULL_FETCH_REUSE_MS = 10 * 60 * 1000;
const MAX_RATE_LIMIT_WAIT_S = 30;
const lastFullFetch = new Map();
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function loadAllMembers(guild, { wait = sleep, now = Date.now } = {}) {
  const last = lastFullFetch.get(guild.id);
  if (last && now() - last < FULL_FETCH_REUSE_MS && guild.members.cache.size) return guild.members.cache;
  for (let attempt = 0; ; attempt++) {
    try {
      const members = await guild.members.fetch();
      lastFullFetch.set(guild.id, now());
      return members;
    } catch (err) {
      const retryAfter = err?.data?.retry_after;
      if (typeof retryAfter !== 'number' || attempt >= 2) throw err;
      await wait(Math.min(retryAfter, MAX_RATE_LIMIT_WAIT_S) * 1000 + 250);
    }
  }
}

function verifiedRoleFor(config, roleAssigned) {
  const map = {
    TRAVELER:  config.roles?.travelerRoleId,
    INITIATE:  config.roles?.initiateRoleId,
    NSFW_ONLY: config.roles?.nsfwOnlyRoleId,
  };
  return map[roleAssigned] ?? null;
}

function contentRoleIds(config) {
  return [config.roles?.travelerRoleId, config.roles?.initiateRoleId, config.roles?.nsfwOnlyRoleId].filter(Boolean);
}

function savedSelfRoles(row) {
  const saved = row.selected_roles;
  if (!saved || typeof saved !== 'object') return [];
  return [...new Set(Object.values(saved).flat().filter(id => typeof id === 'string'))];
}

// An ignore lasts until the member rejoins: a new join is a new situation
function isIgnored(ignore, row) {
  if (!ignore) return false;
  if (!row.last_joined_at) return true;
  return new Date(ignore.ignored_at) >= new Date(row.last_joined_at);
}

// Roles the bot can't add: managed (integration) roles and roles at or above its own top role
function canAssign(role, botTopPosition) {
  return Boolean(role) && !role.managed && role.position < botTopPosition;
}

/**
 * Compares one member with what the bot gave them. Returns a finding or null.
 * `has(id)` says whether the member holds a role; `roleOf(id)` returns the guild role or undefined.
 */
function analyseMember({ row, has, roleOf, config, botTopPosition }) {
  const roles = config.roles ?? {};
  if (roles.jailedRoleId && has(roles.jailedRoleId)) return null;

  const hasContent = contentRoleIds(config).some(id => has(id));
  const split = ids => {
    const missing = [], deleted = [], blocked = [];
    for (const id of [...new Set(ids.filter(Boolean))]) {
      if (has(id)) continue;
      const role = roleOf(id);
      if (!role) deleted.push(id);
      else if (!canAssign(role, botTopPosition)) blocked.push(id);
      else missing.push(id);
    }
    return { missing, deleted, blocked };
  };

  if (row.verification_status === 'VERIFIED') {
    const verifiedRoleId = verifiedRoleFor(config, row.role_assigned);
    if (!verifiedRoleId) {
      return hasContent ? null : { kind: 'NO_SAVED', userId: row.discord_user_id, core: [], self: [], deleted: [], blocked: [] };
    }
    const core = split([hasContent ? null : verifiedRoleId, roles.baseRoleId]);
    const self = split(savedSelfRoles(row));
    const missingAny = core.missing.length + self.missing.length + core.blocked.length + self.blocked.length;
    if (!missingAny) return null;
    const lostCore = !hasContent || core.missing.length > 0 || core.blocked.length > 0;
    return {
      kind: lostCore ? 'CORE' : 'SELF',
      userId: row.discord_user_id,
      core: core.missing,
      self: self.missing,
      deleted: [...core.deleted, ...self.deleted],
      blocked: [...core.blocked, ...self.blocked],
    };
  }

  if (roleCheckRepo.UNVERIFIED_STATUSES.includes(row.verification_status)) {
    if (hasContent || !roles.unverifiedRoleId) return null;
    const u = split([roles.unverifiedRoleId]);
    if (!u.missing.length && !u.blocked.length) return null;
    return { kind: 'UNVERIFIED', userId: row.discord_user_id, core: u.missing, self: [], deleted: u.deleted, blocked: u.blocked };
  }
  return null;
}

// Roles a restore would add for a finding in the given mode ('all' or 'core')
function rolesToRestore(finding, mode) {
  if (!finding || finding.kind === 'NO_SAVED') return [];
  return mode === 'core' ? [...finding.core] : [...finding.core, ...finding.self];
}

// Whether a finding is shown in a mode: "verified role only" hides self-role-only findings
function visibleInMode(finding, mode) {
  return mode === 'core' ? finding.kind !== 'SELF' : true;
}

/**
 * Scans a guild. Loads every member once (one gateway request) instead of one fetch per row.
 * Returns { findings, checked, left, ignored }.
 */
async function scanGuild(guild, config, { days, wait } = {}) {
  const [rows, ignores] = await Promise.all([
    roleCheckRepo.getRoleCheckCandidates(guild.id, days),
    roleCheckRepo.getIgnored(guild.id),
  ]);
  const ignoreById = new Map(ignores.map(i => [i.discord_user_id, i]));
  const members = await loadAllMembers(guild, { wait });
  const botTopPosition = guild.members.me?.roles.highest.position ?? 0;
  const roleOf = id => guild.roles.cache.get(id);

  const findings = [];
  let checked = 0, left = 0, ignored = 0;
  for (const row of rows) {
    const member = members.get(row.discord_user_id);
    if (!member) { left++; continue; }
    checked++;
    const finding = analyseMember({ row, has: id => member.roles.cache.has(id), roleOf, config, botTopPosition });
    if (!finding) continue;
    if (isIgnored(ignoreById.get(row.discord_user_id), row)) { ignored++; continue; }
    finding.tag = member.user.tag;
    findings.push(finding);
  }
  findings.sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind]);
  return { findings, checked, left, ignored };
}

/**
 * Restores roles for the given user ids. Re-checks each member right before adding, so a role
 * a mod gave back in the meantime isn't touched. `pick` (optional, userId → role ids) limits a
 * member to the roles a mod chose. Uses roles.add, never roles.set, so nothing else is removed.
 */
async function restoreMembers(guild, config, userIds, { mode, pick = {}, modTag, onRestored, onProgress }) {
  const rows = await roleCheckRepo.getRoleCheckCandidates(guild.id, 0);
  const rowById = new Map(rows.map(r => [r.discord_user_id, r]));
  const botTopPosition = guild.members.me?.roles.highest.position ?? 0;
  const roleOf = id => guild.roles.cache.get(id);

  const result = { restored: [], nothing: [], failed: [], left: [], rolesAdded: 0 };
  let done = 0;
  for (const userId of userIds) {
    if (onProgress && done > 0) await onProgress(done, userIds.length);
    done++;
    const row = rowById.get(userId);
    const member = row ? await guild.members.fetch(userId).catch(() => null) : null;
    if (!member) { result.left.push(userId); continue; }

    const finding = analyseMember({ row, has: id => member.roles.cache.has(id), roleOf, config, botTopPosition });
    let toAdd = rolesToRestore(finding, mode);
    if (pick[userId]) toAdd = toAdd.filter(id => pick[userId].includes(id));
    if (!toAdd.length) { result.nothing.push(userId); continue; }

    try {
      await member.roles.add(toAdd, `Role check restore by ${modTag}`);
      result.restored.push(userId);
      result.rolesAdded += toAdd.length;
      if (onRestored) await onRestored(userId, toAdd);
    } catch (err) {
      result.failed.push({ userId, error: err.message });
    }
  }
  return result;
}

module.exports = {
  analyseMember,
  rolesToRestore,
  visibleInMode,
  isIgnored,
  scanGuild,
  loadAllMembers,
  restoreMembers,
  verifiedRoleFor,
};
