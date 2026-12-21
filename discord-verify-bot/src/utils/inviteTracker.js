// ============================================================
// INVITE TRACKER — works out which invite a new member used.
//
// Discord never says which invite brought someone in. The only signal is each invite's `uses`
// counter, so we keep a snapshot per guild and diff it against a fresh one on every join.
// Snapshots stay current through inviteCreate / inviteDelete (no polling); a join replaces the
// snapshot with the fresh fetch it just made. Needs the GuildInvites intent (not privileged) and
// the Manage Server permission.
//
// A burst of joins (a Reddit post going live) is the case that matters most and the one a naive
// diff gets wrong. Joins are resolved one at a time per guild; when one fetch shows several uses
// gained, the extra uses are kept as short-lived "credits" for the joins queued behind it.
// ============================================================

const { PermissionFlagsBits } = require('discord.js');
const logger = require('./logger');

const SOURCE = Object.freeze({
  INVITE:    'INVITE',
  VANITY:    'VANITY',
  UNKNOWN:   'UNKNOWN',
  AMBIGUOUS: 'AMBIGUOUS',
  BOT:       'BOT',
});

const CREDIT_TTL_MS = 30_000;

// guildId -> { invites, vanity, credits, active, reason, since }
const guilds = new Map();
// guildId -> tail of that guild's join queue
const queues = new Map();

function stateFor(guildId) {
  let state = guilds.get(guildId);
  if (!state) {
    state = { invites: new Map(), vanity: null, credits: [], active: false, reason: null, since: null };
    guilds.set(guildId, state);
  }
  return state;
}

function toEntry(invite) {
  return {
    code:       invite.code,
    uses:       invite.uses ?? 0,
    maxUses:    invite.maxUses ?? 0,
    inviterId:  invite.inviterId ?? null,
    inviterTag: invite.inviter?.tag?.slice(0, 40) ?? null,
    channelId:  invite.channelId ?? null,
    deleted:    false,
  };
}

function inviteResult(entry) {
  return {
    type:       SOURCE.INVITE,
    code:       entry.code,
    inviterId:  entry.inviterId,
    inviterTag: entry.inviterTag,
    channelId:  entry.channelId,
  };
}

const vanityResult    = (code) => ({ type: SOURCE.VANITY, code });
const unknownResult   = (reason) => ({ type: SOURCE.UNKNOWN, reason });
const ambiguousResult = () => ({ type: SOURCE.AMBIGUOUS });

// Fetches the guild's invites (+ vanity counter). Records WHY tracking is off instead of throwing,
// so a missing permission shows up in /join-stats rather than as silent zeros.
async function takeSnapshot(guild) {
  const state = stateFor(guild.id);
  const me = guild.members?.me;
  if (me && !me.permissions.has(PermissionFlagsBits.ManageGuild)) {
    markInactive(state, guild, 'missing_permission');
    return null;
  }

  try {
    const fetched = await guild.invites.fetch();
    const invites = new Map();
    for (const invite of fetched.values()) invites.set(invite.code, toEntry(invite));

    let vanity = null;
    if (guild.vanityURLCode) {
      vanity = await guild.fetchVanityData().then(v => ({ code: v.code, uses: v.uses ?? 0 }), () => null);
    }
    return { invites, vanity };
  } catch (err) {
    markInactive(state, guild, err.code === 50013 || err.code === 50001 ? 'missing_permission' : 'error', err.message);
    return null;
  }
}

function markInactive(state, guild, reason, detail) {
  if (state.active || state.reason !== reason) {
    logger.warn(`Invite tracking OFF for guild ${guild.id}: ${reason}${detail ? ` (${detail})` : ''}`);
  }
  state.active = false;
  state.reason = reason;
}

function applySnapshot(state, snapshot) {
  state.invites = snapshot.invites;
  state.vanity  = snapshot.vanity;
  state.active  = true;
  state.reason  = null;
  state.since ??= new Date();
}

async function prime(guild) {
  const snapshot = await takeSnapshot(guild);
  if (!snapshot) return false;
  applySnapshot(stateFor(guild.id), snapshot);
  logger.info(`Invite tracking ON for guild ${guild.id}: ${snapshot.invites.size} invites${snapshot.vanity ? ' + vanity URL' : ''}`);
  return true;
}

async function primeGuilds(client, guildIds) {
  for (const guildId of guildIds) {
    const guild = client.guilds.cache.get(guildId);
    if (guild) await prime(guild);
  }
}

function findGains(before, after) {
  const gains = [];
  for (const current of after.invites.values()) {
    const delta = current.uses - (before.invites.get(current.code)?.uses ?? 0);
    if (delta > 0) gains.push({ result: inviteResult(current), delta });
  }
  if (before.vanity && after.vanity && after.vanity.uses > before.vanity.uses) {
    gains.push({ result: vanityResult(after.vanity.code), delta: after.vanity.uses - before.vanity.uses });
  }
  if (gains.length > 0) return gains;

  // An invite whose last use was just spent is deleted by Discord, so it can never show up as a gain.
  // Only trust that when we saw its delete event and it was exactly one use from its limit.
  for (const previous of before.invites.values()) {
    const spent = previous.deleted && previous.maxUses > 0 && previous.uses + 1 === previous.maxUses;
    if (spent && !after.invites.has(previous.code)) {
      gains.push({ result: inviteResult(previous), delta: 1 });
    }
  }
  return gains;
}

function addCredits(state, result, count) {
  const expiresAt = Date.now() + CREDIT_TTL_MS;
  for (let i = 0; i < count; i++) state.credits.push({ result, expiresAt });
}

function takeCredit(state) {
  const now = Date.now();
  state.credits = state.credits.filter(credit => credit.expiresAt > now);
  return state.credits.shift()?.result ?? null;
}

async function diffJoin(guild) {
  const state = stateFor(guild.id);

  const credit = takeCredit(state);
  if (credit) return credit;

  const before = state.active ? { invites: state.invites, vanity: state.vanity } : null;
  const after  = await takeSnapshot(guild);
  if (!after) return unknownResult(state.reason ?? 'error');
  applySnapshot(state, after);
  if (!before) return unknownResult('no_baseline');

  const gains = findGains(before, after);
  const total = gains.reduce((sum, gain) => sum + gain.delta, 0);
  if (total === 0) return unknownResult('no_change');

  if (gains.length === 1) {
    addCredits(state, gains[0].result, gains[0].delta - 1);
    return gains[0].result;
  }

  // Several different invites moved at once: simultaneous joins that can't be paired with an invite
  addCredits(state, ambiguousResult(), total - 1);
  return ambiguousResult();
}

// Resolves which invite the member who just joined used. Never rejects.
// Call it synchronously at the top of the join handler: queue order is arrival order.
function resolveJoin(guild) {
  const previous = queues.get(guild.id) ?? Promise.resolve();
  const task = previous
    .then(() => diffJoin(guild))
    .catch(err => {
      logger.warn(`Invite diff failed for guild ${guild.id}: ${err.message}`);
      return unknownResult('error');
    });
  queues.set(guild.id, task);
  return task;
}

function onInviteCreate(invite) {
  const state = guilds.get(invite.guild?.id);
  if (state?.active) state.invites.set(invite.code, toEntry(invite));
}

// Kept in the snapshot (flagged) rather than removed: Discord may deliver the delete event before
// the join event of the member who spent the last use, and the diff needs the invite to find it.
function onInviteDelete(invite) {
  const entry = guilds.get(invite.guild?.id)?.invites.get(invite.code);
  if (entry) entry.deleted = true;
}

function getStatus(guildId) {
  const state = guilds.get(guildId);
  return { active: Boolean(state?.active), reason: state?.reason ?? null, since: state?.since ?? null };
}

function listInvites(guildId) {
  const state = guilds.get(guildId);
  if (!state?.active) return [];
  return [...state.invites.values()].filter(entry => !entry.deleted).sort((a, b) => b.uses - a.uses);
}

function resetForTests() {
  guilds.clear();
  queues.clear();
}

module.exports = {
  SOURCE, CREDIT_TTL_MS,
  prime, primeGuilds, resolveJoin, onInviteCreate, onInviteDelete, getStatus, listInvites, resetForTests,
};
