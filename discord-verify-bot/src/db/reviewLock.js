const { pool } = require('./connection');
const logger = require('../utils/logger');

// Serialises approve/reject for one member across moderators for the whole handler run, so a second
// mod can never act in the window between "is this still pending?" and "mark it handled".
//
// Session-level advisory lock on a dedicated connection: released explicitly in `finally`, and by
// Postgres itself if the process dies, so a crash can never leave a member permanently locked.
// Needs a direct Postgres connection (Railway's is) — a transaction-mode pooler would break it.
async function withReviewLock(guildId, userId, fn) {
  const client = await pool.connect();
  let discard = false;

  try {
    let locked;
    try {
      const { rows } = await client.query('SELECT pg_try_advisory_lock(hashtext($1), hashtext($2)) AS locked', [guildId, userId]);
      locked = rows[0].locked;
    } catch (err) {
      discard = true;
      throw err;
    }
    if (!locked) return { busy: true };

    try {
      return { busy: false, value: await fn() };
    } finally {
      try {
        await client.query('SELECT pg_advisory_unlock(hashtext($1), hashtext($2))', [guildId, userId]);
      } catch (err) {
        // A connection we could not unlock must not go back to the pool still holding the lock
        discard = true;
        logger.error(`Could not release review lock for ${userId}; discarding the connection:`, { error: err.message });
      }
    }
  } finally {
    client.release(discard);
  }
}

module.exports = { withReviewLock };
