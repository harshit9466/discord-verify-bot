const { pool } = require('./connection');
const cryptoUtil = require('../utils/crypto');
const logger = require('../utils/logger');

const UNIQUE_VIOLATION    = '23505';
const MAX_INSERT_ATTEMPTS = 3;

// A key rotation or corrupt blob must not take the whole history (and the mod queue) down with it
function readSubmission(row) {
  try {
    return cryptoUtil.decryptJsonField(row.submission);
  } catch (err) {
    logger.warn(`Could not decrypt archived submission for rejection ${row.id}: ${err.message}`);
    return null;
  }
}

function rowToRejection(row) {
  return {
    id:            row.id,
    guildId:       row.guild_id,
    userId:        row.discord_user_id,
    rejectionNo:   row.rejection_no,
    reason:        row.reason,
    reasonCode:    row.reason_code,
    rejectedBy:    row.rejected_by,
    rejectedByTag: row.rejected_by_tag,
    rejectedAt:    new Date(row.rejected_at),
    submission:    readSubmission(row),
    logMessageIds: row.log_message_ids ?? [],
    outcome:       row.outcome,
    purgedAt:      row.purged_at ? new Date(row.purged_at) : null,
  };
}

async function createRejection(guildId, userId, { reason, reasonCode = null, rejectedBy, rejectedByTag, submission }) {
  const encrypted = submission ? JSON.stringify(cryptoUtil.encryptJsonField(submission)) : null;

  // rejection_no is MAX+1 inside one statement; the UNIQUE constraint catches a concurrent insert
  for (let attempt = 1; ; attempt++) {
    try {
      const { rows } = await pool.query(`
        INSERT INTO verification_rejections
          (guild_id, discord_user_id, rejection_no, reason, reason_code, rejected_by, rejected_by_tag, submission)
        SELECT $1::varchar, $2::varchar, COALESCE(MAX(rejection_no), 0) + 1,
               $3::text, $7::varchar, $4::varchar, $5::varchar, $6::jsonb
        FROM verification_rejections
        WHERE guild_id = $1::varchar AND discord_user_id = $2::varchar
        RETURNING *
      `, [guildId, userId, reason, rejectedBy, rejectedByTag?.slice(0, 40) ?? null, encrypted, reasonCode]);
      return rowToRejection(rows[0]);
    } catch (err) {
      if (err.code !== UNIQUE_VIOLATION || attempt >= MAX_INSERT_ATTEMPTS) throw err;
    }
  }
}

async function getRejectionsForMember(guildId, userId) {
  const { rows } = await pool.query(
    `SELECT * FROM verification_rejections
     WHERE guild_id = $1 AND discord_user_id = $2
     ORDER BY rejection_no ASC`,
    [guildId, userId],
  );
  return rows.map(rowToRejection);
}

async function setLogMessageIds(rejectionId, messageIds) {
  await pool.query(
    'UPDATE verification_rejections SET log_message_ids = $2::jsonb WHERE id = $1',
    [rejectionId, JSON.stringify(messageIds)],
  );
}

async function markApprovedLater(guildId, userId) {
  await pool.query(
    `UPDATE verification_rejections SET outcome = 'APPROVED_LATER'
     WHERE guild_id = $1 AND discord_user_id = $2 AND outcome = 'OPEN'`,
    [guildId, userId],
  );
}

async function getPurgeCandidates(guildId, retentionDays, limit) {
  const { rows } = await pool.query(`
    SELECT id, log_message_ids
    FROM verification_rejections
    WHERE guild_id = $1
      AND purged_at IS NULL
      AND (submission IS NOT NULL OR jsonb_array_length(log_message_ids) > 0)
      AND rejected_at < NOW() - ($2 * INTERVAL '1 day')
    ORDER BY rejected_at ASC
    LIMIT $3
  `, [guildId, retentionDays, limit]);
  return rows.map(r => ({ id: r.id, logMessageIds: r.log_message_ids ?? [] }));
}

// Members whose LATEST rejection is old enough for a nudge: still rejected, still in the server, not
// reminded yet. The lookback keeps a freshly enabled reminder from DMing members rejected months ago.
async function getReminderCandidates(guildId, afterDays, lookbackDays, limit) {
  const { rows } = await pool.query(`
    SELECT r.id, r.discord_user_id, r.reason, r.rejected_at, (r.submission IS NOT NULL) AS has_submission
    FROM (
      SELECT DISTINCT ON (discord_user_id) *
      FROM verification_rejections
      WHERE guild_id = $1
      ORDER BY discord_user_id, rejected_at DESC, id DESC
    ) r
    JOIN members m ON m.guild_id = r.guild_id AND m.discord_user_id = r.discord_user_id
    WHERE m.verification_status = 'REJECTED'
      AND (m.last_left_at IS NULL OR m.last_joined_at >= m.last_left_at)
      AND m.reminders_stopped_at IS NULL
      AND (m.reminders_snoozed_until IS NULL OR m.reminders_snoozed_until <= NOW())
      AND r.reminded_at IS NULL
      AND r.rejected_at < NOW() - ($2::int * INTERVAL '1 day')
      AND r.rejected_at > NOW() - (($2::int + $3::int) * INTERVAL '1 day')
    ORDER BY r.rejected_at ASC
    LIMIT $4
  `, [guildId, afterDays, lookbackDays, limit]);
  return rows.map(r => ({
    id:         r.id,
    userId:     r.discord_user_id,
    reason:     r.reason,
    rejectedAt: new Date(r.rejected_at),
    hasSubmission: r.has_submission,
  }));
}

async function markReminded(rejectionId) {
  await pool.query('UPDATE verification_rejections SET reminded_at = NOW() WHERE id = $1', [rejectionId]);
}

async function markPurged(rejectionIds) {
  if (rejectionIds.length === 0) return;
  await pool.query(`
    UPDATE verification_rejections
    SET submission = NULL, log_message_ids = '[]'::jsonb, purged_at = NOW()
    WHERE id = ANY($1::int[])
  `, [rejectionIds]);
}

module.exports = {
  createRejection,
  getRejectionsForMember,
  setLogMessageIds,
  markApprovedLater,
  getPurgeCandidates,
  markPurged,
  getReminderCandidates,
  markReminded,
};
