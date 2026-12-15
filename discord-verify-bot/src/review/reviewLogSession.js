const crypto = require('crypto');

// A search result message carries its filters here rather than in the component customId
// (Discord caps customId at 100 chars). In-memory on purpose: it is throwaway UI state —
// after a restart the mod just re-runs the search.
const TTL_MS       = 30 * 60 * 1000;
const MAX_SESSIONS = 500;

const sessions = new Map();

function prune(now = Date.now()) {
  for (const [id, s] of sessions) {
    if (now - s.touchedAt > TTL_MS) sessions.delete(id);
  }
  // Map iterates in insertion order, so the oldest go first
  for (const id of sessions.keys()) {
    if (sessions.size <= MAX_SESSIONS) break;
    sessions.delete(id);
  }
}

function emptyFilters() {
  return {
    userId: null, name: null, modId: null, reason: null, reasonCode: null,
    period: 'all', from: null, to: null,
    minRejections: null, status: null, content: null, roleId: null,
  };
}

function createSession({ guildId, ownerId, view, filters = emptyFilters(), page = 0 }) {
  prune();
  const id = crypto.randomBytes(4).toString('hex');
  sessions.set(id, { id, guildId, ownerId, view, filters, page, touchedAt: Date.now() });
  return sessions.get(id);
}

function getSession(id) {
  const session = sessions.get(id);
  if (!session) return null;
  if (Date.now() - session.touchedAt > TTL_MS) {
    sessions.delete(id);
    return null;
  }
  session.touchedAt = Date.now();
  return session;
}

module.exports = { createSession, getSession, emptyFilters };
