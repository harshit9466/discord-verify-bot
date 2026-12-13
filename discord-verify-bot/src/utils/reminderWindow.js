// ============================================================
// REMINDER WINDOW — "stop reminders after X days" setting
//
// verificationSettings.reminderStopDays:
//   0 / missing  = no limit (reminders repeat until the member verifies,
//                  leaves or is kicked — same as before this setting existed)
//   1..365       = stop reminding once this many days have passed since the
//                  member's latest join
// ============================================================

const MAX_REMINDER_STOP_DAYS = 365;

/**
 * Saved setting ko safe integer mein convert karta hai.
 * Kuch bhi invalid ya missing ho toh 0 (no limit) — purane servers ka behaviour same rehta hai.
 */
function getReminderStopDays(verifSettings) {
  const days = verifSettings?.reminderStopDays;
  return Number.isInteger(days) && days > 0 && days <= MAX_REMINDER_STOP_DAYS ? days : 0;
}

/**
 * Mod panel modal ka raw input validate karta hai.
 * Returns { value } on success, { error } on failure.
 */
function parseReminderStopDays(raw, reminderHours) {
  const text = String(raw ?? '').trim();
  if (text === '') return { value: 0 };
  if (!/^\d+$/.test(text)) {
    return { error: '❌ Invalid "stop reminders after" value — enter a whole number of days (0 = never stop).' };
  }
  const days = parseInt(text, 10);
  if (days > MAX_REMINDER_STOP_DAYS) {
    return { error: `❌ "Stop reminders after" can be at most ${MAX_REMINDER_STOP_DAYS} days (0 = never stop).` };
  }
  if (days > 0 && days * 24 <= reminderHours) {
    return { error: `❌ "Stop reminders after" (${days} day${days === 1 ? '' : 's'}) must be longer than the first reminder delay (${reminderHours}h), otherwise no reminder would ever be sent.` };
  }
  return { value: days };
}

module.exports = { MAX_REMINDER_STOP_DAYS, getReminderStopDays, parseReminderStopDays };
