// ============================================================
// ROLE CHECK — weekly report schedule (India time, no daylight saving)
//
// Settings live in verificationSettings:
//   roleCheckWeeklyDay   0-6 = Sunday-Saturday, -1 = off   (default 0, Sunday)
//   roleCheckWeeklyHour  0-23, IST                        (default 12, noon)
// ============================================================

const IST_OFFSET_MS = 330 * 60 * 1000;
const DAY_MS  = 24 * 60 * 60 * 1000;
const WEEK_MS = 7 * DAY_MS;
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const DEFAULT_DAY  = 0;
const DEFAULT_HOUR = 12;
// After a restart or a first deploy, a slot missed by more than this is skipped, not sent late
const LATE_LIMIT_MS = 6 * 60 * 60 * 1000;

function getWeeklySchedule(vs = {}) {
  const day  = Number.isInteger(vs.roleCheckWeeklyDay)  && vs.roleCheckWeeklyDay  >= -1 && vs.roleCheckWeeklyDay  <= 6  ? vs.roleCheckWeeklyDay  : DEFAULT_DAY;
  const hour = Number.isInteger(vs.roleCheckWeeklyHour) && vs.roleCheckWeeklyHour >= 0  && vs.roleCheckWeeklyHour <= 23 ? vs.roleCheckWeeklyHour : DEFAULT_HOUR;
  return { enabled: day !== -1, day, hour };
}

// The latest scheduled moment at or before `now` (a real Date, UTC inside)
function lastSlotBefore(now, { day, hour }) {
  const ist = new Date(now.getTime() + IST_OFFSET_MS);
  const slotIst = Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate(), hour)
    - ((ist.getUTCDay() - day + 7) % 7) * DAY_MS;
  let slot = slotIst - IST_OFFSET_MS;
  if (slot > now.getTime()) slot -= WEEK_MS;
  return new Date(slot);
}

// Whether the weekly report is due now. lastRunAt = when the previous one was sent (or null).
function isWeeklyDue(now, schedule, lastRunAt) {
  if (!schedule.enabled) return false;
  const slot = lastSlotBefore(now, schedule);
  if (lastRunAt && new Date(lastRunAt) >= slot) return false;
  return now.getTime() - slot.getTime() <= LATE_LIMIT_MS;
}

function hourLabel(hour) {
  const h12 = hour % 12 === 0 ? 12 : hour % 12;
  return `${h12} ${hour < 12 ? 'AM' : 'PM'}`;
}

function describeSchedule(schedule) {
  return schedule.enabled ? `every ${DAYS[schedule.day]} at ${hourLabel(schedule.hour)} IST` : 'off';
}

module.exports = { getWeeklySchedule, lastSlotBefore, isWeeklyDue, describeSchedule, hourLabel, DAYS, LATE_LIMIT_MS };
