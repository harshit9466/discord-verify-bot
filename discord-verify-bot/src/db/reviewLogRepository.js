const { pool } = require('./connection');
const cryptoUtil = require('../utils/crypto');
const logger = require('../utils/logger');

const PAGE_SIZE = 10;
// Name / content / role filters live inside encrypted JSON, so they are matched in the app after
// SQL has applied every other filter. The scan is bounded; callers surface `truncated` to the mod.
const SCAN_CAP = 3000;

const EVENT_LIMIT = 12;

function escapeLike(text) {
  return text.replace(/[\\%_]/g, '\\$&');
}

function safeDecrypt(value) {
  try {
    return cryptoUtil.decryptJsonField(value);
  } catch (err) {
    logger.warn('Review log: could not decrypt a stored submission: ' + err.message);
    return null;
  }
}

function paramBuilder(guildId) {
  const params = [guildId];
  const add = (value) => {
    params.push(value);
    return `$${params.length}`;
  };
  return { params, add };
}

function matchesName(needle, usernames, displayNames) {
  const n = needle.toLowerCase();
  return (usernames ?? []).some(u => String(u).toLowerCase().includes(n))
    || displayNames.some(d => d && String(d).toLowerCase().includes(n));
}

function hasRole(selectedRoles, roleId) {
  return Object.values(selectedRoles ?? {}).flat().includes(roleId);
}

function stripPrivate(row) {
  return Object.fromEntries(Object.entries(row).filter(([key]) => !key.startsWith('_')));
}

// `sql` has no LIMIT. With a decrypt-needing filter the whole (capped) set is fetched and filtered
// here; otherwise SQL paginates and a window COUNT supplies the total.
async function runSearch({ sql, params, needsScan, page, mapRow, keep }) {
  if (needsScan) {
    const { rows } = await pool.query(`${sql} LIMIT ${SCAN_CAP + 1}`, params);
    const truncated = rows.length > SCAN_CAP;
    const kept = rows.slice(0, SCAN_CAP).map(mapRow).filter(keep);
    const lastPage = Math.max(0, Math.ceil(kept.length / PAGE_SIZE) - 1);
    const clamped = Math.min(page, lastPage);
    return {
      rows: kept.slice(clamped * PAGE_SIZE, (clamped + 1) * PAGE_SIZE).map(stripPrivate),
      total: kept.length,
      page: clamped,
      truncated,
    };
  }

  const { rows } = await pool.query(`${sql} LIMIT ${PAGE_SIZE} OFFSET ${page * PAGE_SIZE}`, params);
  if (rows.length === 0 && page > 0) {
    // Data shrank since the page was rendered — land on the last page that still exists
    const first = await runSearch({ sql, params, needsScan, page: 0, mapRow, keep });
    const lastPage = Math.max(0, Math.ceil(first.total / PAGE_SIZE) - 1);
    return lastPage === 0 ? first : runSearch({ sql, params, needsScan, page: lastPage, mapRow, keep });
  }
  return {
    rows: rows.map(mapRow).map(stripPrivate),
    total: rows.length > 0 ? Number(rows[0].match_total) : 0,
    page,
    truncated: false,
  };
}

/**
 * Rejected log, one row per member: their latest rejection that matches the filters,
 * how many rejections matched, and their lifetime total.
 */
async function searchRejected(guildId, f, page = 0) {
  const { params, add } = paramBuilder(guildId);
  const where = ['r.guild_id = $1'];
  if (f.userId) where.push(`r.discord_user_id = ${add(f.userId)}`);
  if (f.modId)  where.push(`r.rejected_by = ${add(f.modId)}`);
  if (f.reason) where.push(`r.reason ILIKE ${add('%' + escapeLike(f.reason) + '%')}`);
  if (f.reasonCode) where.push(`r.reason_code = ${add(f.reasonCode)}`);
  if (f.from)   where.push(`r.rejected_at >= ${add(f.from)}`);
  if (f.to)     where.push(`r.rejected_at < ${add(f.to)}`);

  const outer = [];
  if (f.status)         outer.push(`mem.verification_status = ${add(f.status)}`);
  if (f.minRejections)  outer.push(`t.total >= ${add(f.minRejections)}`);

  const needsScan = Boolean(f.name || f.content || f.roleId);

  const sql = `
    WITH matched AS (
      SELECT r.* FROM verification_rejections r WHERE ${where.join(' AND ')}
    ),
    latest AS (
      SELECT DISTINCT ON (discord_user_id) *
      FROM matched
      ORDER BY discord_user_id, rejected_at DESC, id DESC
    ),
    counts AS (
      SELECT discord_user_id, COUNT(*)::int AS matched_count FROM matched GROUP BY discord_user_id
    ),
    totals AS (
      SELECT discord_user_id, COUNT(*)::int AS total
      FROM verification_rejections WHERE guild_id = $1 GROUP BY discord_user_id
    )
    SELECT l.discord_user_id, l.rejection_no, l.reason, l.rejected_by, l.rejected_by_tag, l.rejected_at,
           ${needsScan ? 'l.submission' : 'NULL::jsonb AS submission'},
           c.matched_count, t.total, mem.verification_status, mem.username_history,
           COUNT(*) OVER() AS match_total
    FROM latest l
    JOIN counts c ON c.discord_user_id = l.discord_user_id
    JOIN totals t ON t.discord_user_id = l.discord_user_id
    LEFT JOIN members mem ON mem.guild_id = $1 AND mem.discord_user_id = l.discord_user_id
    ${outer.length ? 'WHERE ' + outer.join(' AND ') : ''}
    ORDER BY l.rejected_at DESC, l.id DESC`;

  const mapRow = (row) => {
    const submission = needsScan ? safeDecrypt(row.submission) : null;
    return {
      userId:       row.discord_user_id,
      rejectionNo:  row.rejection_no,
      reason:       row.reason,
      rejectedBy:   row.rejected_by,
      rejectedByTag: row.rejected_by_tag,
      rejectedAt:   new Date(row.rejected_at),
      matchedCount: row.matched_count,
      total:        row.total,
      status:       row.verification_status ?? null,
      usernames:    row.username_history ?? [],
      displayName:  submission?.intro?.displayName ?? null,
      _submission:  submission,
    };
  };

  const keep = (row) => {
    if (f.name && !matchesName(f.name, row.usernames, [row.displayName])) return false;
    if (f.content && row._submission?.contentPreference !== f.content) return false;
    if (f.roleId && !hasRole(row._submission?.selectedRoles, f.roleId)) return false;
    return true;
  };

  return runSearch({ sql, params, needsScan, page, mapRow, keep });
}

/**
 * Verified log: verified members with the mod who approved them and how many times they were
 * rejected before getting in.
 */
async function searchVerified(guildId, f, page = 0) {
  const { params, add } = paramBuilder(guildId);
  const where = ["mem.guild_id = $1", "mem.verification_status = 'VERIFIED'"];
  if (f.userId)        where.push(`mem.discord_user_id = ${add(f.userId)}`);
  if (f.modId)         where.push(`ap.triggered_by = ${add(f.modId)}`);
  if (f.from)          where.push(`mem.verified_at >= ${add(f.from)}`);
  if (f.to)            where.push(`mem.verified_at < ${add(f.to)}`);
  if (f.minRejections) where.push(`COALESCE(rc.cnt, 0) >= ${add(f.minRejections)}`);
  if (f.content)       where.push(`mem.content_preference = ${add(f.content)}`);
  if (f.roleId) {
    where.push(`EXISTS (
      SELECT 1
      FROM jsonb_each(mem.selected_roles) AS e(k, v),
           jsonb_array_elements_text(CASE WHEN jsonb_typeof(e.v) = 'array' THEN e.v ELSE '[]'::jsonb END) AS x(role_id)
      WHERE x.role_id = ${add(f.roleId)}
    )`);
  }

  const needsScan = Boolean(f.name);

  const sql = `
    SELECT mem.discord_user_id, mem.verified_at, mem.role_assigned, mem.content_preference,
           mem.username_history,
           ${needsScan ? 'mem.intro' : 'NULL::jsonb AS intro'},
           ap.triggered_by AS approved_by, ap.notes AS approval_notes,
           COALESCE(rc.cnt, 0) AS rejection_count,
           COUNT(*) OVER() AS match_total
    FROM members mem
    LEFT JOIN LATERAL (
      SELECT e.triggered_by, e.notes FROM events e
      WHERE e.guild_id = mem.guild_id AND e.discord_user_id = mem.discord_user_id AND e.event_type = 'VERIFIED'
      ORDER BY e.event_at DESC LIMIT 1
    ) ap ON true
    LEFT JOIN LATERAL (
      SELECT COUNT(*)::int AS cnt FROM verification_rejections r
      WHERE r.guild_id = mem.guild_id AND r.discord_user_id = mem.discord_user_id
    ) rc ON true
    WHERE ${where.join(' AND ')}
    ORDER BY mem.verified_at DESC NULLS LAST, mem.id DESC`;

  const mapRow = (row) => {
    const intro = needsScan ? safeDecrypt(row.intro) : null;
    return {
      userId:         row.discord_user_id,
      verifiedAt:     row.verified_at ? new Date(row.verified_at) : null,
      roleAssigned:   row.role_assigned,
      contentPref:    row.content_preference,
      approvedBy:     row.approved_by ?? null,
      approvedByTag:  row.approval_notes?.replace(/^Approved by\s*/i, '') || null,
      rejectionCount: row.rejection_count,
      usernames:      row.username_history ?? [],
      displayName:    intro?.displayName ?? null,
    };
  };

  const keep = (row) => !f.name || matchesName(f.name, row.usernames, [row.displayName]);

  return runSearch({ sql, params, needsScan, page, mapRow, keep });
}

/**
 * Any member, any status — used by /member search and the panel's "Any member" search.
 */
async function searchMembers(guildId, f, page = 0) {
  const { params, add } = paramBuilder(guildId);
  const joined = 'COALESCE(mem.last_joined_at, mem.first_joined_at)';
  const where = ['mem.guild_id = $1'];
  if (f.userId)        where.push(`mem.discord_user_id = ${add(f.userId)}`);
  if (f.status)        where.push(`mem.verification_status = ${add(f.status)}`);
  if (f.from)          where.push(`${joined} >= ${add(f.from)}`);
  if (f.to)            where.push(`${joined} < ${add(f.to)}`);
  if (f.minRejections) where.push(`COALESCE(rc.cnt, 0) >= ${add(f.minRejections)}`);
  if (f.content)       where.push(`mem.content_preference = ${add(f.content)}`);
  if (f.roleId) {
    where.push(`EXISTS (
      SELECT 1
      FROM jsonb_each(mem.selected_roles) AS e(k, v),
           jsonb_array_elements_text(CASE WHEN jsonb_typeof(e.v) = 'array' THEN e.v ELSE '[]'::jsonb END) AS x(role_id)
      WHERE x.role_id = ${add(f.roleId)}
    )`);
  }

  const needsScan = Boolean(f.name);

  const sql = `
    SELECT mem.discord_user_id, mem.verification_status, mem.first_joined_at, mem.last_joined_at,
           mem.username_history,
           ${needsScan ? 'mem.intro, lr.submission AS last_rejection_submission'
                       : 'NULL::jsonb AS intro, NULL::jsonb AS last_rejection_submission'},
           COALESCE(rc.cnt, 0) AS rejection_count,
           COUNT(*) OVER() AS match_total
    FROM members mem
    LEFT JOIN LATERAL (
      SELECT COUNT(*)::int AS cnt FROM verification_rejections r
      WHERE r.guild_id = mem.guild_id AND r.discord_user_id = mem.discord_user_id
    ) rc ON true
    ${needsScan ? `LEFT JOIN LATERAL (
      SELECT r.submission FROM verification_rejections r
      WHERE r.guild_id = mem.guild_id AND r.discord_user_id = mem.discord_user_id
      ORDER BY r.rejected_at DESC LIMIT 1
    ) lr ON true` : ''}
    WHERE ${where.join(' AND ')}
    ORDER BY ${joined} DESC NULLS LAST, mem.id DESC`;

  const mapRow = (row) => {
    const approved = needsScan ? safeDecrypt(row.intro) : null;
    const rejected = needsScan ? safeDecrypt(row.last_rejection_submission) : null;
    return {
      userId:         row.discord_user_id,
      status:         row.verification_status,
      joinedAt:       row.last_joined_at ?? row.first_joined_at ? new Date(row.last_joined_at ?? row.first_joined_at) : null,
      rejectionCount: row.rejection_count,
      usernames:      row.username_history ?? [],
      displayName:    approved?.displayName ?? rejected?.intro?.displayName ?? null,
      _names:         [approved?.displayName, rejected?.intro?.displayName],
    };
  };

  const keep = (row) => !f.name || matchesName(f.name, row.usernames, row._names);

  return runSearch({ sql, params, needsScan, page, mapRow, keep });
}

// Mods that appear in the log, for the "filter by mod" dropdown (Discord caps a select at 25 options)
async function getModeratorOptions(guildId, view) {
  const sql = view === 'rejected'
    ? `SELECT rejected_by AS mod_id, MAX(rejected_by_tag) AS tag, COUNT(*)::int AS cnt
       FROM verification_rejections
       WHERE guild_id = $1 AND rejected_by IS NOT NULL
       GROUP BY rejected_by ORDER BY cnt DESC LIMIT 24`
    : `SELECT triggered_by AS mod_id, MAX(REGEXP_REPLACE(notes, '^Approved by\\s*', '', 'i')) AS tag, COUNT(*)::int AS cnt
       FROM events
       WHERE guild_id = $1 AND event_type = 'VERIFIED' AND triggered_by IS NOT NULL
       GROUP BY triggered_by ORDER BY cnt DESC LIMIT 24`;
  const { rows } = await pool.query(sql, [guildId]);
  return rows.map(r => ({ id: r.mod_id, tag: r.tag || null, count: r.cnt }));
}

async function getMemberEvents(guildId, userId) {
  const { rows } = await pool.query(
    `SELECT event_type, event_at, triggered_by, notes
     FROM events
     WHERE guild_id = $1 AND discord_user_id = $2
     ORDER BY event_at DESC, id DESC
     LIMIT ${EVENT_LIMIT}`,
    [guildId, userId],
  );
  return rows.map(r => ({
    type:        r.event_type,
    at:          new Date(r.event_at),
    triggeredBy: r.triggered_by,
    notes:       r.notes,
  }));
}

/**
 * Signals worth a mod's attention on a queue card. Everything here already sits in the DB:
 * rejoins and join-time names (members), timeout kicks (events) and rejections in OTHER servers.
 */
async function getRiskSignals(guildId, userId) {
  const [own, elsewhere] = await Promise.all([
    pool.query(`
      SELECT mem.rejoin_count, mem.username_history,
             (SELECT COUNT(*)::int FROM events e
              WHERE e.guild_id = $1 AND e.discord_user_id = $2 AND e.event_type = 'KICKED') AS kicks
      FROM members mem
      WHERE mem.guild_id = $1 AND mem.discord_user_id = $2
    `, [guildId, userId]),
    pool.query(`
      SELECT guild_id, COUNT(*)::int AS cnt
      FROM verification_rejections
      WHERE discord_user_id = $2 AND guild_id <> $1
      GROUP BY guild_id
      ORDER BY cnt DESC
    `, [guildId, userId]),
  ]);

  const row = own.rows[0];
  return {
    rejoins:           row?.rejoin_count ?? 0,
    kicks:             row?.kicks ?? 0,
    usernames:         row?.username_history ?? [],
    rejectedElsewhere: elsewhere.rows.map(r => ({ guildId: r.guild_id, count: r.cnt })),
  };
}

module.exports = {
  PAGE_SIZE,
  SCAN_CAP,
  searchRejected,
  searchVerified,
  searchMembers,
  getModeratorOptions,
  getMemberEvents,
  getRiskSignals,
};
