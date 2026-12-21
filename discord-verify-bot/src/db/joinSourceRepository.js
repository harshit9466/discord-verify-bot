const { pool } = require('./connection');
const cryptoUtil = require('../utils/crypto');
const logger = require('../utils/logger');
const { classifyHowFound } = require('../utils/howFoundClassifier');

const BACKFILL_BATCH = 500;

// ---------------------------------------------------------------- recording

// `source` is an inviteTracker result: { type, code?, inviterId?, inviterTag?, channelId? }
async function recordJoin(guildId, userId, { joinedAt, isRejoin, source }) {
  await pool.query(
    `INSERT INTO join_sources
       (guild_id, discord_user_id, joined_at, is_rejoin, source_type, invite_code, inviter_id, inviter_tag, channel_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [
      guildId, userId, joinedAt, isRejoin, source.type,
      source.code ?? null, source.inviterId ?? null, source.inviterTag ?? null, source.channelId ?? null,
    ],
  );
}

async function setFoundVia(guildId, userId, category) {
  await pool.query(
    'UPDATE members SET found_via = $3 WHERE guild_id = $1 AND discord_user_id = $2',
    [guildId, userId, category],
  );
}

// ---------------------------------------------------------------- invite labels

async function getLabels(guildId) {
  const { rows } = await pool.query('SELECT invite_code, label FROM invite_labels WHERE guild_id = $1', [guildId]);
  return new Map(rows.map(row => [row.invite_code, row.label]));
}

async function setLabel(guildId, code, label, setBy) {
  await pool.query(
    `INSERT INTO invite_labels (guild_id, invite_code, label, set_by)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (guild_id, invite_code) DO UPDATE SET label = EXCLUDED.label, set_by = EXCLUDED.set_by, set_at = NOW()`,
    [guildId, code, label, setBy],
  );
}

async function removeLabel(guildId, code) {
  const { rowCount } = await pool.query(
    'DELETE FROM invite_labels WHERE guild_id = $1 AND invite_code = $2',
    [guildId, code],
  );
  return rowCount > 0;
}

// ---------------------------------------------------------------- stats
// `from` = null means all time. Outcome columns use the member's CURRENT status, so a recent
// joiner who is still mid-verification simply isn't counted in any outcome yet.

async function getSourceStats(guildId, from) {
  const [totals, sources, tracking] = await Promise.all([
    pool.query(
      `SELECT COUNT(*) FILTER (WHERE NOT is_rejoin AND source_type <> 'BOT')::int AS new_joins,
              COUNT(*) FILTER (WHERE is_rejoin AND source_type <> 'BOT')::int     AS rejoins,
              COUNT(*) FILTER (WHERE NOT is_rejoin AND source_type IN ('INVITE', 'VANITY'))::int AS attributed
       FROM join_sources
       WHERE guild_id = $1 AND ($2::timestamptz IS NULL OR joined_at >= $2)`,
      [guildId, from],
    ),
    pool.query(
      `SELECT CASE WHEN s.source_type = 'INVITE' THEN COALESCE(l.label, s.invite_code) ELSE s.source_type END AS source_key,
              s.source_type,
              (l.label IS NOT NULL)                       AS labelled,
              MIN(s.invite_code)                          AS code,
              MAX(s.inviter_tag)                          AS inviter_tag,
              COUNT(DISTINCT s.invite_code)::int          AS codes,
              COUNT(*)::int                               AS joins,
              COUNT(*) FILTER (WHERE m.verification_status = 'VERIFIED')::int                           AS verified,
              COUNT(*) FILTER (WHERE m.verification_status = 'REJECTED')::int                           AS rejected,
              COUNT(*) FILTER (WHERE m.verification_status IN ('LEFT_UNVERIFIED', 'TIMED_OUT'))::int    AS left_unverified
       FROM join_sources s
       LEFT JOIN invite_labels l ON l.guild_id = s.guild_id AND l.invite_code = s.invite_code
       LEFT JOIN members m       ON m.guild_id = s.guild_id AND m.discord_user_id = s.discord_user_id
       WHERE s.guild_id = $1 AND NOT s.is_rejoin AND s.source_type <> 'BOT'
         AND ($2::timestamptz IS NULL OR s.joined_at >= $2)
       GROUP BY 1, 2, 3
       ORDER BY joins DESC, source_key`,
      [guildId, from],
    ),
    pool.query('SELECT MIN(joined_at) AS since FROM join_sources WHERE guild_id = $1', [guildId]),
  ]);

  return {
    newJoins:   totals.rows[0].new_joins,
    rejoins:    totals.rows[0].rejoins,
    attributed: totals.rows[0].attributed,
    trackingSince: tracking.rows[0].since ? new Date(tracking.rows[0].since) : null,
    sources: sources.rows.map(row => ({
      key:           row.source_key,
      type:          row.source_type,
      labelled:      row.labelled,
      code:          row.code,
      inviterTag:    row.inviter_tag,
      codes:         row.codes,
      joins:         row.joins,
      verified:      row.verified,
      rejected:      row.rejected,
      leftUnverified: row.left_unverified,
    })),
  };
}

// Counts members by when they FIRST joined, so it works for history from before invite tracking too
async function getHowFoundStats(guildId, from) {
  const { rows } = await pool.query(
    `SELECT COALESCE(found_via, 'none') AS category,
            COUNT(*)::int AS members,
            COUNT(*) FILTER (WHERE verification_status = 'VERIFIED')::int                        AS verified,
            COUNT(*) FILTER (WHERE verification_status = 'REJECTED')::int                        AS rejected,
            COUNT(*) FILTER (WHERE verification_status IN ('LEFT_UNVERIFIED', 'TIMED_OUT'))::int AS left_unverified
     FROM members
     WHERE guild_id = $1 AND ($2::timestamptz IS NULL OR first_joined_at >= $2)
     GROUP BY 1
     ORDER BY members DESC, category`,
    [guildId, from],
  );
  return rows.map(row => ({
    category:       row.category,
    members:        row.members,
    verified:       row.verified,
    rejected:       row.rejected,
    leftUnverified: row.left_unverified,
  }));
}

// ---------------------------------------------------------------- backfill

// `pickIntro` maps the decrypted blob to the intro object (members store it directly,
// archived rejections nest it under `intro`). Returns null when the blob can't be decrypted.
function categoryFromBlob(stored, pickIntro) {
  try {
    return classifyHowFound(pickIntro(cryptoUtil.decryptJsonField(stored))?.howFound);
  } catch {
    return null;
  }
}

async function applyCategories(ids, categories) {
  if (ids.length === 0) return 0;
  const { rowCount } = await pool.query(
    `UPDATE members m SET found_via = u.category
     FROM UNNEST($1::int[], $2::text[]) AS u(id, category)
     WHERE m.id = u.id AND m.found_via IS NULL`,
    [ids, categories],
  );
  return rowCount;
}

// Walks `query` (which takes the last seen member id and returns member_id + the encrypted blob)
// in batches until it runs dry. Rows that can't be decrypted are skipped and retried on the next boot.
async function backfillFrom(query, blobColumn, pickIntro) {
  let lastId = 0;
  let updated = 0;
  let skipped = 0;
  for (;;) {
    const { rows } = await pool.query(query, [lastId, BACKFILL_BATCH]);
    if (rows.length === 0) break;
    lastId = rows[rows.length - 1].member_id;

    const ids = [];
    const categories = [];
    for (const row of rows) {
      const category = categoryFromBlob(row[blobColumn], pickIntro);
      if (category === null) { skipped++; continue; }
      ids.push(row.member_id);
      categories.push(category);
    }
    updated += await applyCategories(ids, categories);
  }
  return { updated, skipped };
}

// Fills members.found_via for everyone who answered the intro form before this column existed.
// Idempotent (only touches rows still NULL), so it is safe to run on every boot.
async function backfillFoundVia() {
  // Verified members: the intro lives on the member row
  const verified = await backfillFrom(
    `SELECT id AS member_id, intro FROM members
     WHERE found_via IS NULL AND intro <> '{}'::jsonb AND id > $1
     ORDER BY id LIMIT $2`,
    'intro',
    intro => intro,
  );

  // Everyone else who was rejected: use their latest archived submission
  const rejected = await backfillFrom(
    `SELECT DISTINCT ON (m.id) m.id AS member_id, r.submission
     FROM members m
     JOIN verification_rejections r ON r.guild_id = m.guild_id AND r.discord_user_id = m.discord_user_id
     WHERE m.found_via IS NULL AND r.submission IS NOT NULL AND m.id > $1
     ORDER BY m.id, r.rejected_at DESC
     LIMIT $2`,
    'submission',
    submission => submission?.intro,
  );

  const result = {
    updated: verified.updated + rejected.updated,
    skipped: verified.skipped + rejected.skipped,
  };
  if (result.updated > 0 || result.skipped > 0) {
    logger.info(`found_via backfill: ${result.updated} members classified, ${result.skipped} unreadable`);
  }
  return result;
}

module.exports = {
  recordJoin, setFoundVia,
  getLabels, setLabel, removeLabel,
  getSourceStats, getHowFoundStats,
  backfillFoundVia,
};
