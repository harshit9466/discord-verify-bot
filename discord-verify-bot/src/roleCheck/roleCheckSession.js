const crypto = require('crypto');

// Throwaway UI state for one moderator's role check (like reviewLogSession). After a restart the
// mod just opens Role Check again; nothing here is needed to restore roles correctly, because a
// restore re-checks every member against Discord and the database first.
const TTL_MS       = 30 * 60 * 1000;
const MAX_SESSIONS = 200;
const sessions = new Map();

function prune(now = Date.now()) {
  for (const [id, s] of sessions) if (now - s.touchedAt > TTL_MS) sessions.delete(id);
  for (const id of sessions.keys()) {
    if (sessions.size <= MAX_SESSIONS) break;
    sessions.delete(id);
  }
}

function createSession({ guildId, ownerId, days = 7, mode = 'all' }) {
  prune();
  const id = crypto.randomBytes(4).toString('hex');
  sessions.set(id, {
    id, guildId, ownerId, days, mode,
    scan: null,            // { findings, checked, left, ignored, at }
    page: 0,
    selected: new Set(),   // user ids picked in the results list
    pickUserId: null,      // member whose roles are being chosen one by one
    ignored: [], ignoredPage: 0, ignoredSelected: new Set(),
    touchedAt: Date.now(),
  });
  return sessions.get(id);
}

function getSession(id) {
  const s = sessions.get(id);
  if (!s) return null;
  if (Date.now() - s.touchedAt > TTL_MS) { sessions.delete(id); return null; }
  s.touchedAt = Date.now();
  return s;
}

module.exports = { createSession, getSession };
