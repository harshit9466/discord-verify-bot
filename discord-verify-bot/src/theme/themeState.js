// ============================================================
// THEME STATE — in-memory view of which guilds have a theme on
//
// Embeds and the mod panel read this synchronously on every render, so it must not
// touch the database. themeService keeps it in step with guild_themes.
// No requires here on purpose: embeds.js and components.js import this module.
// ============================================================

const STATUS = {
  OFF:       'OFF',
  APPLYING:  'APPLYING',
  ON:        'ON',
  REVERTING: 'REVERTING',
};

const byGuild = new Map();

function set(guildId, { theme, status }) {
  if (!status || status === STATUS.OFF) byGuild.delete(guildId);
  else byGuild.set(guildId, { theme, status });
}

function get(guildId) {
  return byGuild.get(guildId) ?? { theme: null, status: STATUS.OFF };
}

// Festive look in embeds while the theme is going on or on, not while it is being taken off
function isFestive(guildId) {
  const s = byGuild.get(guildId)?.status;
  return s === STATUS.ON || s === STATUS.APPLYING;
}

module.exports = { STATUS, set, get, isFestive };
