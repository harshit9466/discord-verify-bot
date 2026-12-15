const logger = require('./logger');
const embeds = require('./embeds');
const rejectionRepo = require('../db/rejectionRepository');

const BATCH_SIZE = 25;
// Only rejections newer than (afterDays + this) are nudged, so switching the reminder on never
// DMs people who were rejected months ago and have clearly moved on.
const REMINDER_WINDOW_DAYS = 30;

// One DM per rejection, sent `afterDays` after it, to members who are still rejected and still in
// the server. The row is marked BEFORE the DM goes out: a crash can lose a reminder, never repeat one.
async function sendRejectionReminders(guild, afterDays) {
  const candidates = await rejectionRepo.getReminderCandidates(guild.id, afterDays, REMINDER_WINDOW_DAYS, BATCH_SIZE);
  if (candidates.length === 0) return 0;

  let sent = 0;
  for (const candidate of candidates) {
    await rejectionRepo.markReminded(candidate.id);

    const member = await guild.members.fetch(candidate.userId).catch(() => null);
    if (!member) continue;

    await member.user.send({
      embeds: [embeds.buildRejectionReminderEmbed(guild.name, candidate.reason, candidate.rejectedAt, { prefill: candidate.hasSubmission })],
    }).then(() => { sent++; }).catch(() => {});
  }

  logger.info(`Rejection reminders: ${sent}/${candidates.length} DMs delivered in ${guild.id}`);
  return sent;
}

module.exports = { sendRejectionReminders, REMINDER_WINDOW_DAYS };
