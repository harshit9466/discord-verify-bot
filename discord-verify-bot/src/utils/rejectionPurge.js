const logger = require('./logger');
const rejectionRepo = require('../db/rejectionRepository');

const BATCH_SIZE = 100;
const UNKNOWN_MESSAGE = 10008;

// Deletes archived rejected submissions (DB snapshot + the rejected-log channel copies) older than
// retentionDays. Reason, mod and date stay, so rejection counts and history keep working.
async function purgeExpiredRejections(guild, config, retentionDays) {
  const candidates = await rejectionRepo.getPurgeCandidates(guild.id, retentionDays, BATCH_SIZE);
  if (candidates.length === 0) return 0;

  const logChannel = guild.channels.cache.get(config.channels?.rejectedLogChannelId);
  if (!logChannel) {
    logger.warn(`Rejection purge: rejected log channel not found in ${guild.id} — only DB copies are deleted`);
  }

  for (const candidate of candidates) {
    if (!logChannel) break;
    for (const messageId of candidate.logMessageIds) {
      await logChannel.messages.delete(messageId).catch(err => {
        if (err.code !== UNKNOWN_MESSAGE) {
          logger.warn(`Rejection purge: could not delete log message ${messageId}: ${err.message}`);
        }
      });
    }
  }

  await rejectionRepo.markPurged(candidates.map(c => c.id));
  logger.info(`Rejection purge: removed ${candidates.length} archived submissions older than ${retentionDays}d in ${guild.id}`);
  return candidates.length;
}

module.exports = { purgeExpiredRejections };
