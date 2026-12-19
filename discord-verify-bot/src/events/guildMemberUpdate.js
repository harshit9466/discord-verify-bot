// ============================================================
// GUILD MEMBER UPDATE — Member ka kuch update hua
//
// Hum sirf ek specific case handle karte hain:
//   member.pending: true → false
//   Matlab: User ne Discord ka native "Membership Screening" complete kar liya
//   (woh popup jisme Discord khud rules dikhata hai aur Accept button hota hai)
//
// Jab tak pending = true, user buttons click nahi kar sakta.
// Isliye guildMemberAdd mein message nahi bheja — yahan bhejte hain.
//
// Agar server mein Membership Screening disabled hai toh yeh event
// is purpose ke liye kabhi relevant nahi hoga.
//
// Second case (restoreStrippedUnverifiedRole): another bot overwrites the member's full role
// list right after join and drops @Unverified. We put it back the moment that event arrives.
// ============================================================

const logger = require('../utils/logger');
const { getGuildConfig } = require('../config/configManager');
const { initState } = require('../utils/stateManager');
const { sendVerificationMessage } = require('./guildMemberAdd');
const memberRepo = require('../db/memberRepository');
const { takeMissingRoles } = require('../utils/autoVerifyRoleGuard');

// Carl-bot's autorole lands ~200-450ms after our own roles.add, so a short window is enough.
// A longer window would start fighting moderators who remove @Unverified on purpose.
const JOIN_WINDOW_MS = 30 * 1000;
const RESTORE_COOLDOWN_MS = 60 * 1000;
const recentlyRestored = new Set();

module.exports = {
  name: 'guildMemberUpdate',

  async execute(oldMember, newMember) {
    await restoreStrippedUnverifiedRole(oldMember, newMember);
    await restoreStrippedAutoVerifyRoles(newMember);

    // Sirf tab care karo jab pending true → false ho
    // Yeh = user ne Discord's Membership Screening accept kar liya
    if (!oldMember.pending || newMember.pending) return;

    const { guild, user } = newMember;
    logger.info(`${user.tag} completed Discord membership screening in ${guild.name}`);

    const config = getGuildConfig(guild.id);
    if (!config) return;

    // Channel mode mein persistent panel handle karta hai — koi message nahi bhejna
    // User ab buttons click kar sakta hai (screening done) → woh khud panel pe jaayega
    if (config.settings.verificationMode === 'channel') {
      logger.info(`${user.tag} screening done — channel mode, persistent panel will handle it`);
      return;
    }

    // DM mode: State initialize karo aur verification DM bhejo
    await initState(guild.id, user.id);
    await sendVerificationMessage(newMember, config, guild);
  },
};

// A full-list role write based on a stale snapshot (seen with Carl-bot) can silently drop
// @Unverified a few hundred ms after we add it. This event is the only moment we can notice
// that without polling. Never throws: it must not block the screening handling below it.
async function restoreStrippedUnverifiedRole(oldMember, newMember) {
  const { guild, user } = newMember;
  const roles = getGuildConfig(guild.id)?.roles;
  const unverifiedRoleId = roles?.unverifiedRoleId;
  if (!unverifiedRoleId) return;
  if (!oldMember.roles.cache.has(unverifiedRoleId) || newMember.roles.cache.has(unverifiedRoleId)) return;

  if (!newMember.joinedTimestamp) return;
  const joinedAgoMs = Date.now() - newMember.joinedTimestamp;
  if (joinedAgoMs > JOIN_WINDOW_MS) return;

  const replacementRoleIds = [roles.travelerRoleId, roles.initiateRoleId, roles.nsfwOnlyRoleId, roles.jailedRoleId]
    .filter(Boolean);
  if (replacementRoleIds.some(id => newMember.roles.cache.has(id))) return;

  const cooldownKey = `${guild.id}:${newMember.id}`;
  if (recentlyRestored.has(cooldownKey)) return;
  recentlyRestored.add(cooldownKey);
  setTimeout(() => recentlyRestored.delete(cooldownKey), RESTORE_COOLDOWN_MS).unref();

  try {
    // A returning verified member is being auto-verified by guildMemberAdd, which removes @Unverified itself
    // (restoreStrippedAutoVerifyRoles puts its roles back if another bot wipes them).
    const record = await memberRepo.findMember(newMember.id, guild.id);
    if (record?.verification_status === 'VERIFIED' && record.role_assigned) return;

    const unverifiedRole = guild.roles.cache.get(unverifiedRoleId);
    if (!unverifiedRole) {
      logger.warn(`@Unverified role ${unverifiedRoleId} not found in ${guild.name} — cannot restore for ${user.tag}`);
      return;
    }

    logger.warn(`@Unverified stripped from ${user.tag} ${joinedAgoMs}ms after join in ${guild.name} — restoring`);
    await newMember.roles.add(unverifiedRole, 'Restore @Unverified removed by another bot right after join');
    logger.info(`@Unverified restored for ${user.tag}`);
  } catch (err) {
    logger.error(`Failed to restore @Unverified for ${user.tag}:`, { error: err.message });
  }
}

// Carl-bot's AutoRoles can land just after guildMemberAdd auto-verifies a returning member and
// wipe the roles we restored (its write is a full role list from a stale snapshot). Put back only
// the roles we restored, once, within the guard's window; roles other bots added stay.
// Never throws: it must not block the screening handling.
async function restoreStrippedAutoVerifyRoles(newMember) {
  const { guild, user } = newMember;
  try {
    const missing = takeMissingRoles(guild.id, newMember.id, new Set(newMember.roles.cache.keys()))
      .filter(id => guild.roles.cache.has(id));
    if (!missing.length) return;

    logger.warn(`Auto-verified roles stripped from ${user.tag} in ${guild.name} (${missing.length} role(s)) — restoring`);
    await newMember.roles.add(missing, 'Restore auto-verified roles removed by another bot right after join');
    logger.info(`Auto-verified roles restored for ${user.tag}`);
  } catch (err) {
    logger.error(`Failed to restore auto-verified roles for ${user.tag}:`, { error: err.message });
  }
}
