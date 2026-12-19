const { pool } = require('./connection');

// Statuses whose members should hold @Unverified while they are in the server
const UNVERIFIED_STATUSES = ['PENDING', 'AWAITING_MOD', 'REJECTED'];

// days = 0 means all time. The time frame is the member's latest join or verification.
async function getRoleCheckCandidates(guildId, days) {
  const { rows } = await pool.query(`
    SELECT discord_user_id, verification_status, role_assigned, selected_roles,
           last_joined_at, verified_at, first_joined_at
    FROM members
    WHERE guild_id = $1
      AND verification_status = ANY($3::text[] || ARRAY['VERIFIED'])
      AND ($2::int = 0 OR GREATEST(last_joined_at, verified_at, first_joined_at) >= NOW() - ($2::int * INTERVAL '1 day'))
    ORDER BY GREATEST(last_joined_at, verified_at, first_joined_at) DESC NULLS LAST
  `, [guildId, days, UNVERIFIED_STATUSES]);
  return rows;
}

async function getIgnored(guildId) {
  const { rows } = await pool.query(`
    SELECT i.discord_user_id, i.ignored_by, i.ignored_by_tag, i.ignored_at, m.last_joined_at
    FROM role_check_ignores i
    LEFT JOIN members m ON m.guild_id = i.guild_id AND m.discord_user_id = i.discord_user_id
    WHERE i.guild_id = $1
    ORDER BY i.ignored_at DESC
  `, [guildId]);
  return rows;
}

async function ignoreMembers(guildId, userIds, modId, modTag) {
  if (!userIds.length) return;
  await pool.query(`
    INSERT INTO role_check_ignores (guild_id, discord_user_id, ignored_by, ignored_by_tag)
    SELECT $1, uid, $3, $4 FROM unnest($2::text[]) AS uid
    ON CONFLICT (guild_id, discord_user_id) DO UPDATE
      SET ignored_by = EXCLUDED.ignored_by, ignored_by_tag = EXCLUDED.ignored_by_tag, ignored_at = NOW()
  `, [guildId, userIds, modId, modTag?.slice(0, 40) ?? null]);
}

async function unignoreMembers(guildId, userIds) {
  if (!userIds.length) return;
  await pool.query(
    'DELETE FROM role_check_ignores WHERE guild_id = $1 AND discord_user_id = ANY($2::text[])',
    [guildId, userIds],
  );
}

async function getLastWeeklyAt(guildId) {
  const { rows } = await pool.query('SELECT role_check_weekly_at FROM guild_settings WHERE guild_id = $1', [guildId]);
  return rows[0]?.role_check_weekly_at ?? null;
}

async function setLastWeeklyAt(guildId, at) {
  await pool.query(`
    INSERT INTO guild_settings (guild_id, role_check_weekly_at) VALUES ($1, $2)
    ON CONFLICT (guild_id) DO UPDATE SET role_check_weekly_at = EXCLUDED.role_check_weekly_at
  `, [guildId, at]);
}

module.exports = {
  UNVERIFIED_STATUSES,
  getRoleCheckCandidates,
  getIgnored,
  ignoreMembers,
  unignoreMembers,
  getLastWeeklyAt,
  setLastWeeklyAt,
};
