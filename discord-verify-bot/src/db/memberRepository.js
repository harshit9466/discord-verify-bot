const { pool } = require('./connection');
const cryptoUtil = require('../utils/crypto');

async function findMember(discordUserId, guildId) {
  const { rows } = await pool.query(
    'SELECT * FROM members WHERE discord_user_id = $1 AND guild_id = $2',
    [discordUserId, guildId]
  );
  const row = rows[0];
  if (!row) return null;
  return { ...row, intro: cryptoUtil.decryptJsonField(row.intro) };
}

async function upsertMemberOnJoin(discordUserId, guildId, username, joinedAt = new Date()) {
  await pool.query(`
    INSERT INTO members (discord_user_id, guild_id, username_history, first_joined_at, last_joined_at)
    VALUES ($1, $2, $3::jsonb, $4, $4)
    ON CONFLICT (discord_user_id, guild_id) DO UPDATE SET
      last_joined_at      = $4,
      rejoin_count        = members.rejoin_count + 1,
      reminder_sent_at    = NULL,
      reminders_stopped_at = NULL,
      reminders_snoozed_until = NULL,
      snooze_reminder_sent_at = NULL,
      verification_status = CASE
        WHEN members.verification_status IN ('TIMED_OUT', 'LEFT_UNVERIFIED') THEN 'PENDING'
        ELSE members.verification_status
      END,
      username_history    = CASE
        WHEN members.username_history @> $3::jsonb THEN members.username_history
        ELSE members.username_history || $3::jsonb
      END
  `, [discordUserId, guildId, JSON.stringify([username]), joinedAt]);
}

async function saveMemberOnVerify(discordUserId, guildId, { contentPreference, roleAssigned, selectedRoles, intro }) {
  await pool.query(`
    UPDATE members
    SET verification_status = 'VERIFIED',
        verified_at         = NOW(),
        content_preference  = $3,
        role_assigned       = $4,
        selected_roles      = $5::jsonb,
        intro               = $6::jsonb
    WHERE discord_user_id = $1 AND guild_id = $2
  `, [
    discordUserId,
    guildId,
    contentPreference,
    roleAssigned,
    JSON.stringify(selectedRoles ?? {}),
    JSON.stringify(cryptoUtil.encryptJsonField(intro ?? {})),
  ]);
}

async function updateMemberOnLeave(discordUserId, guildId) {
  await pool.query(
    `UPDATE members
     SET last_left_at = NOW(),
         verification_status = CASE
           WHEN verification_status IN ('VERIFIED', 'REJECTED') THEN verification_status
           ELSE 'LEFT_UNVERIFIED'
         END
     WHERE discord_user_id = $1 AND guild_id = $2`,
    [discordUserId, guildId]
  );
}

async function updateMemberStatus(discordUserId, guildId, status) {
  await pool.query(
    'UPDATE members SET verification_status = $3 WHERE discord_user_id = $1 AND guild_id = $2',
    [discordUserId, guildId, status]
  );
}

// reminderStopDays: 0 = no limit. Otherwise members whose latest join is older
// than this many days are skipped (window restarts if they leave and rejoin).
// Members who tapped "Stop reminders" or "Snooze" are skipped here
// (snoozed members get their one reminder from getMembersNeedingSnoozeReminder).
async function getMembersNeedingReminder(guildId, reminderHours, reminderStopDays = 0) {
  const { rows } = await pool.query(`
    SELECT discord_user_id FROM members
    WHERE guild_id = $1
      AND verification_status NOT IN ('VERIFIED', 'TIMED_OUT', 'REJECTED', 'LEFT_UNVERIFIED')
      AND first_joined_at < NOW() - ($2 * INTERVAL '1 hour')
      AND (reminder_sent_at IS NULL OR reminder_sent_at < NOW() - ($2 * INTERVAL '1 hour'))
      AND reminders_stopped_at IS NULL
      AND reminders_snoozed_until IS NULL
      AND ($3::int <= 0 OR COALESCE(last_joined_at, first_joined_at) > NOW() - ($3 * INTERVAL '1 day'))
  `, [guildId, reminderHours, reminderStopDays]);
  return rows;
}

async function getUnverifiedMembers(guildId) {
  const { rows } = await pool.query(`
    SELECT discord_user_id, first_joined_at, reminder_sent_at, reminders_stopped_at, reminders_snoozed_until, verification_status
    FROM members
    WHERE guild_id = $1
      AND verification_status NOT IN ('VERIFIED', 'TIMED_OUT', 'REJECTED', 'LEFT_UNVERIFIED')
    ORDER BY first_joined_at ASC
    LIMIT 50
  `, [guildId]);
  return rows;
}

async function getMembersNeedingKick(guildId, autoKickHours) {
  const { rows } = await pool.query(`
    SELECT discord_user_id FROM members
    WHERE guild_id = $1
      AND verification_status NOT IN ('VERIFIED', 'TIMED_OUT', 'REJECTED', 'LEFT_UNVERIFIED')
      AND first_joined_at < NOW() - ($2 * INTERVAL '1 hour')
  `, [guildId, autoKickHours]);
  return rows;
}

async function markReminderSent(discordUserId, guildId) {
  await pool.query(
    'UPDATE members SET reminder_sent_at = NOW() WHERE discord_user_id = $1 AND guild_id = $2',
    [discordUserId, guildId]
  );
}

/**
 * Member ne reminder DM pe "Stop reminders" dabaya.
 * Returns true if this call stopped them, false if already stopped / no row.
 */
async function stopReminders(discordUserId, guildId) {
  const { rowCount } = await pool.query(
    `UPDATE members SET reminders_stopped_at = NOW()
     WHERE discord_user_id = $1 AND guild_id = $2 AND reminders_stopped_at IS NULL`,
    [discordUserId, guildId]
  );
  return rowCount > 0;
}

/**
 * Member ne "Snooze" dabaya — reminders pause till snoozed_until, phir ek reminder.
 * Snoozing again restarts it. Returns false if no row / already stopped.
 */
async function snoozeReminders(discordUserId, guildId, days) {
  const { rows } = await pool.query(
    `UPDATE members
     SET reminders_snoozed_until = NOW() + ($3 * INTERVAL '1 day'),
         snooze_reminder_sent_at = NULL
     WHERE discord_user_id = $1 AND guild_id = $2 AND reminders_stopped_at IS NULL
     RETURNING reminders_snoozed_until`,
    [discordUserId, guildId, days]
  );
  return rows[0]?.reminders_snoozed_until ?? null;
}

/**
 * Snooze khatam ho gaya, aur unka ek reminder abhi nahi gaya.
 */
async function getMembersNeedingSnoozeReminder(guildId) {
  const { rows } = await pool.query(`
    SELECT discord_user_id FROM members
    WHERE guild_id = $1
      AND verification_status NOT IN ('VERIFIED', 'TIMED_OUT', 'REJECTED', 'LEFT_UNVERIFIED')
      AND reminders_stopped_at IS NULL
      AND reminders_snoozed_until IS NOT NULL
      AND reminders_snoozed_until <= NOW()
      AND snooze_reminder_sent_at IS NULL
  `, [guildId]);
  return rows;
}

async function markSnoozeReminderSent(discordUserId, guildId) {
  await pool.query(
    `UPDATE members SET snooze_reminder_sent_at = NOW(), reminder_sent_at = NOW()
     WHERE discord_user_id = $1 AND guild_id = $2`,
    [discordUserId, guildId]
  );
}

async function getAllUnverifiedUserIds(guildId) {
  const { rows } = await pool.query(`
    SELECT discord_user_id FROM members
    WHERE guild_id = $1
      AND verification_status NOT IN ('VERIFIED', 'TIMED_OUT', 'REJECTED', 'LEFT_UNVERIFIED')
  `, [guildId]);
  return rows.map(r => r.discord_user_id);
}

async function getVerifiedInOtherGuilds(discordUserId, currentGuildId) {
  const { rows } = await pool.query(
    `SELECT guild_id FROM members
     WHERE discord_user_id = $1 AND guild_id != $2 AND verification_status = 'VERIFIED'`,
    [discordUserId, currentGuildId],
  );
  return rows.map(r => r.guild_id);
}

module.exports = {
  findMember,
  upsertMemberOnJoin,
  saveMemberOnVerify,
  updateMemberOnLeave,
  updateMemberStatus,
  getMembersNeedingReminder,
  getMembersNeedingKick,
  markReminderSent,
  stopReminders,
  snoozeReminders,
  getMembersNeedingSnoozeReminder,
  markSnoozeReminderSent,
  getVerifiedInOtherGuilds,
  getUnverifiedMembers,
  getAllUnverifiedUserIds,
};
