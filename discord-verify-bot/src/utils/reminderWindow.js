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
//   missing / true = reminder DMs carry the member's Stop / Snooze buttons
//   false          = no buttons on reminder DMs
//
// Snooze (member's choice, 1 / 3 / 7 / custom days): reminders pause, then the
// member gets exactly ONE reminder when the snooze ends — regular reminders
// and the day limit no longer apply to them (until they rejoin).
// ============================================================

const DEFAULT_REMINDER_STOP_DAYS = 7;
const MAX_REMINDER_STOP_DAYS     = 365;
const SNOOZE_PRESET_DAYS         = [1, 3, 7];
const MAX_SNOOZE_DAYS            = 90;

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

/**
 * Member ke snooze days validate karta hai (button value ya custom modal input).
 * Returns { value } on success, { error } on failure.
 */
function parseSnoozeDays(raw) {
  const text = String(raw ?? '').trim();
  if (!/^\d+$/.test(text)) {
    return { error: `Please enter a whole number of days, from 1 to ${MAX_SNOOZE_DAYS}.` };
  }
  const days = parseInt(text, 10);
  if (days < 1 || days > MAX_SNOOZE_DAYS) {
    return { error: `Please enter a whole number of days, from 1 to ${MAX_SNOOZE_DAYS}.` };
  }
  return { value: days };
}

module.exports = {
  DEFAULT_REMINDER_STOP_DAYS,
  MAX_REMINDER_STOP_DAYS,
  SNOOZE_PRESET_DAYS,
  MAX_SNOOZE_DAYS,
  parseSnoozeDays,
  getReminderStopDays,
  areReminderButtonsEnabled,
  parseReminderStopDays,
};
