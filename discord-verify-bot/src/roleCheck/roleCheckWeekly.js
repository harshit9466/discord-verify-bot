// ============================================================
// ROLE CHECK — weekly report job. Posts a summary in the mod panel channel (or the log channel)
// with an "Open report" button. It never changes anyone's roles.
// ============================================================

const logger = require('../utils/logger');
const roleCheckRepo = require('../db/roleCheckRepository');
const { scanGuild } = require('./roleCheckScan');
const { getWeeklySchedule, isWeeklyDue } = require('./roleCheckSchedule');
const { buildWeeklyPost } = require('./roleCheckView');

async function runWeeklyRoleCheck(guild, config, now = new Date()) {
  const schedule = getWeeklySchedule(config.verificationSettings);
  if (!schedule.enabled) return false;

  const lastRunAt = await roleCheckRepo.getLastWeeklyAt(guild.id);
  if (!isWeeklyDue(now, schedule, lastRunAt)) return false;

  const channelId = config.panelChannelId ?? config.channels?.logChannelId;
  const channel = channelId ? guild.channels.cache.get(channelId) : null;
  if (!channel) {
    logger.warn(`Weekly role check: no mod panel or log channel found in ${guild.id} — skipped`);
    await roleCheckRepo.setLastWeeklyAt(guild.id, now);
    return false;
  }

  // Marked first, so a crash halfway can't post the same report twice
  await roleCheckRepo.setLastWeeklyAt(guild.id, now);
  const scan = await scanGuild(guild, config, { days: 7 });
  await channel.send(buildWeeklyPost(guild.id, scan, schedule));
  logger.info(`Weekly role check posted in ${guild.id}: ${scan.findings.length} found, ${scan.checked} checked`);
  return true;
}

module.exports = { runWeeklyRoleCheck };
