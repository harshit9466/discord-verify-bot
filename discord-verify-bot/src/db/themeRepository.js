const { pool } = require('./connection');

// One row per guild: which theme, where it stands, and the snapshot of everything it changed.
// Original images (icon, banner, the bot's server avatar) are kept byte-for-byte in
// guild_theme_blobs, because an old CDN link is not guaranteed to keep working.

async function getTheme(guildId) {
  const { rows } = await pool.query(`
    SELECT guild_id, theme, status, snapshot, changed_by, changed_by_tag, changed_at, last_result, skipped_parts, hat_style, hat_placement
    FROM guild_themes WHERE guild_id = $1
  `, [guildId]);
  return rows[0] ?? null;
}

async function getAllThemes() {
  const { rows } = await pool.query('SELECT guild_id, theme, status, snapshot FROM guild_themes');
  return rows;
}

async function saveTheme(guildId, { theme, status, snapshot, changedBy, changedByTag, lastResult }) {
  await pool.query(`
    INSERT INTO guild_themes (guild_id, theme, status, snapshot, changed_by, changed_by_tag, changed_at, last_result)
    VALUES ($1, $2, $3, $4::jsonb, $5, $6, NOW(), $7::jsonb)
    ON CONFLICT (guild_id) DO UPDATE SET
      theme          = EXCLUDED.theme,
      status         = EXCLUDED.status,
      snapshot       = EXCLUDED.snapshot,
      changed_by     = COALESCE(EXCLUDED.changed_by, guild_themes.changed_by),
      changed_by_tag = COALESCE(EXCLUDED.changed_by_tag, guild_themes.changed_by_tag),
      changed_at     = NOW(),
      last_result    = COALESCE(EXCLUDED.last_result, guild_themes.last_result)
  `, [guildId, theme, status, JSON.stringify(snapshot ?? {}), changedBy ?? null, changedByTag?.slice(0, 40) ?? null, lastResult ? JSON.stringify(lastResult) : null]);
}

// Progress writes during a run: snapshot only, so an interrupted run can still be reverted
async function saveSnapshot(guildId, snapshot) {
  await pool.query(
    'UPDATE guild_themes SET snapshot = $2::jsonb WHERE guild_id = $1',
    [guildId, JSON.stringify(snapshot)],
  );
}

async function setStatus(guildId, status) {
  await pool.query('UPDATE guild_themes SET status = $2 WHERE guild_id = $1', [guildId, status]);
}

// Parts a mod switched off for this server. Kept across turn on / turn off.
async function setSkippedParts(guildId, parts, { theme }) {
  await pool.query(`
    INSERT INTO guild_themes (guild_id, theme, status, skipped_parts) VALUES ($1, $2, 'OFF', $3::jsonb)
    ON CONFLICT (guild_id) DO UPDATE SET skipped_parts = EXCLUDED.skipped_parts
  `, [guildId, theme, JSON.stringify(parts)]);
}

// The santa hat style a mod picked for this server. Kept across turn on / turn off.
// placement: a mod's own position for the hat on the server icon, or null for the style's default
async function setHatStyle(guildId, style, { theme, placement = null }) {
  await pool.query(`
    INSERT INTO guild_themes (guild_id, theme, status, hat_style, hat_placement) VALUES ($1, $2, 'OFF', $3, $4::jsonb)
    ON CONFLICT (guild_id) DO UPDATE SET hat_style = EXCLUDED.hat_style, hat_placement = EXCLUDED.hat_placement
  `, [guildId, theme, style, placement ? JSON.stringify(placement) : null]);
}

async function saveBlob(guildId, key, mime, data) {
  await pool.query(`
    INSERT INTO guild_theme_blobs (guild_id, blob_key, mime, data) VALUES ($1, $2, $3, $4)
    ON CONFLICT (guild_id, blob_key) DO UPDATE SET mime = EXCLUDED.mime, data = EXCLUDED.data, saved_at = NOW()
  `, [guildId, key, mime, data]);
}

async function getBlob(guildId, key) {
  const { rows } = await pool.query(
    'SELECT mime, data FROM guild_theme_blobs WHERE guild_id = $1 AND blob_key = $2',
    [guildId, key],
  );
  return rows[0] ?? null;
}

async function deleteBlob(guildId, key) {
  await pool.query('DELETE FROM guild_theme_blobs WHERE guild_id = $1 AND blob_key = $2', [guildId, key]);
}

module.exports = { getTheme, getAllThemes, saveTheme, saveSnapshot, setStatus, setSkippedParts, setHatStyle, saveBlob, getBlob, deleteBlob };
