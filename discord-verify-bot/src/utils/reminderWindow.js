// ============================================================
// REMINDER WINDOW — "stop reminders after X days" + DM buttons settings
//
// verificationSettings.reminderStopDays:
//   missing     = default (7 days)
//   0           = no limit (reminders repeat until the member verifies,
//                 leaves or is kicked)
//   1..365      = stop reminding once this many days have passed since the
//                 member's latest join
//
// verificationSettings.reminderButtonsEnabled:
//   missing / true = reminder DMs carry the member's "Stop reminders" button
//   false          = no buttons on reminder DMs
// ============================================================

const DEFAULT_REMINDER_STOP_DAYS = 7;
const MAX_REMINDER_STOP_DAYS     = 365;

/**
 * Saved setting ko safe integer mein convert karta hai.
 * Missing ya invalid ho toh default (7 days); 0 explicitly = never stop.
 */
function getReminderStopDays(verifSettings) {
  const days = verifSettings?.reminderStopDays;
  if (days === 0) return 0;
  return Number.isInteger(days) && days > 0 && days <= MAX_REMINDER_STOP_DAYS ? days : DEFAULT_REMINDER_STOP_DAYS;
}

/**
 * Reminder DM pe member ke buttons dikhane hain ya nahi (default ON).
 */
function areReminderButtonsEnabled(verifSettings) {
  return verifSettings?.reminderButtonsEnabled !== false;
}

/**
 * Mod panel modal ka raw input validate karta hai.
 * Returns { value } on success, { error } on failure.
 */
function parseReminderStopDays(raw, reminderHours) {
  const text = String(raw ?? '').trim();
  if (text === '') return { value: DEFAULT_REMINDER_STOP_DAYS };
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

module.exports = {
  DEFAULT_REMINDER_STOP_DAYS,
  MAX_REMINDER_STOP_DAYS,
  getReminderStopDays,
  areReminderButtonsEnabled,
  parseReminderStopDays,
};
