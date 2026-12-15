const { pool } = require('./connection');
const { getPreset } = require('../utils/rejectionPresets');

async function getStats(guildId, days = 7) {
  // days = 0 means all-time — use a large number to avoid restructuring queries
  const d = days === 0 ? 36500 : days;

  const [joins, verified, rejected, autoVerified, avgTime, totalUnverified, totalPendingReview, totalLeftUnverified, awaitingResubmission] = await Promise.all([
    pool.query(`SELECT COUNT(*) FROM events WHERE guild_id = $1 AND event_type = 'JOIN'    AND event_at > NOW() - ($2 * INTERVAL '1 day')`, [guildId, d]),
    pool.query(`SELECT COUNT(*) FROM events WHERE guild_id = $1 AND event_type = 'VERIFIED' AND event_at > NOW() - ($2 * INTERVAL '1 day')`, [guildId, d]),
    pool.query(`SELECT COUNT(*) FROM events WHERE guild_id = $1 AND event_type = 'REJECTED' AND event_at > NOW() - ($2 * INTERVAL '1 day')`, [guildId, d]),
    pool.query(`SELECT COUNT(*) FROM events WHERE guild_id = $1 AND event_type = 'REJOIN'   AND event_at > NOW() - ($2 * INTERVAL '1 day')`, [guildId, d]),
    pool.query(
      `SELECT ROUND(AVG(EXTRACT(EPOCH FROM (verified_at - first_joined_at)) / 3600)::numeric, 1) AS avg_hours
       FROM members WHERE guild_id = $1 AND verified_at > NOW() - ($2 * INTERVAL '1 day')`,
      [guildId, d]
    ),
    pool.query(`SELECT COUNT(*) FROM members WHERE guild_id = $1 AND verification_status = 'PENDING'`,          [guildId]),
    pool.query(`SELECT COUNT(*) FROM members WHERE guild_id = $1 AND verification_status = 'AWAITING_MOD'`,     [guildId]),
    pool.query(`SELECT COUNT(*) FROM members WHERE guild_id = $1 AND verification_status = 'LEFT_UNVERIFIED'`,  [guildId]),
    // A rejected member who left stays REJECTED in the DB; only count those still in the server
    pool.query(
      `SELECT COUNT(*) FROM members
       WHERE guild_id = $1 AND verification_status = 'REJECTED'
         AND (last_left_at IS NULL OR last_joined_at >= last_left_at)`,
      [guildId]
    ),
  ]);

  return {
    joins:                parseInt(joins.rows[0].count),
    verified:             parseInt(verified.rows[0].count),
    rejected:             parseInt(rejected.rows[0].count),
    autoVerified:         parseInt(autoVerified.rows[0].count),
    avgVerifyHours:       parseFloat(avgTime.rows[0].avg_hours) || 0,
    totalUnverified:      parseInt(totalUnverified.rows[0].count),
    totalPendingReview:   parseInt(totalPendingReview.rows[0].count),
    totalLeftUnverified:  parseInt(totalLeftUnverified.rows[0].count),
    totalAwaitingResubmission: parseInt(awaitingResubmission.rows[0].count),
  };
}

async function getTopRejectionReasons(guildId, days = 30, limit = 5) {
  const d = days === 0 ? 36500 : days;
  // Preset reasons group by their code; free-text ("other" / pre-preset) reasons group by normalized
  // text, so "Age unclear" and "age unclear." no longer count as two different reasons.
  const { rows } = await pool.query(`
    SELECT grp,
           MAX(CASE WHEN reason_code IS NOT NULL AND reason_code <> 'other' THEN reason_code END) AS code,
           MAX(reason) AS sample,
           COUNT(*)::int AS count,
           MAX(rejected_at) AS last_at
    FROM (
      SELECT reason, reason_code, rejected_at,
             CASE WHEN reason_code IS NULL OR reason_code = 'other'
                  THEN LOWER(BTRIM(reason)) ELSE reason_code END AS grp
      FROM verification_rejections
      WHERE guild_id = $1
        AND rejected_at > NOW() - ($2 * INTERVAL '1 day')
    ) t
    GROUP BY grp
    ORDER BY count DESC, last_at DESC
    LIMIT $3
  `, [guildId, d, limit]);
  return rows.map(r => ({
    reason: getPreset(r.code)?.label ?? r.sample,
    count:  r.count,
  }));
}

async function getTotalVerifiedCount() {
  const { rows } = await pool.query(
    `SELECT COUNT(*) FROM members WHERE verification_status = 'VERIFIED'`
  );
  return parseInt(rows[0].count);
}

module.exports = { getStats, getTopRejectionReasons, getTotalVerifiedCount };
