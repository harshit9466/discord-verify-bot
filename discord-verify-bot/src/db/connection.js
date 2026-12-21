const { Pool } = require('pg');
const logger   = require('../utils/logger');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  // Railway internal URL (.railway.internal) needs no SSL; external/local URLs do
  ssl: process.env.DATABASE_URL?.includes('.railway.internal') ? false : { rejectUnauthorized: false },
  max: 10,
  idleTimeoutMillis:    30000,
  connectionTimeoutMillis: 5000,
});

pool.on('error', (err) => {
  logger.error('Unexpected PostgreSQL pool error:', { error: err.message });
});

async function initDb() {
  const client = await pool.connect();
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS members (
        id                  SERIAL PRIMARY KEY,
        discord_user_id     VARCHAR(20)  NOT NULL,
        guild_id            VARCHAR(20)  NOT NULL,
        username_history    JSONB        NOT NULL DEFAULT '[]',
        first_joined_at     TIMESTAMPTZ,
        last_joined_at      TIMESTAMPTZ,
        last_left_at        TIMESTAMPTZ,
        verified_at         TIMESTAMPTZ,
        verification_status VARCHAR(20)  NOT NULL DEFAULT 'PENDING',
        content_preference  VARCHAR(20),
        role_assigned       VARCHAR(20),
        selected_roles      JSONB        NOT NULL DEFAULT '{}',
        intro               JSONB        NOT NULL DEFAULT '{}',
        rejoin_count        INTEGER      NOT NULL DEFAULT 0,
        notes               TEXT,
        UNIQUE(discord_user_id, guild_id)
      );

      CREATE TABLE IF NOT EXISTS events (
        id               SERIAL PRIMARY KEY,
        discord_user_id  VARCHAR(20)  NOT NULL,
        guild_id         VARCHAR(20)  NOT NULL,
        event_type       VARCHAR(30)  NOT NULL,
        event_at         TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
        triggered_by     VARCHAR(20),
        notes            TEXT
      );

      CREATE TABLE IF NOT EXISTS mod_subscribers (
        id                    SERIAL PRIMARY KEY,
        discord_user_id       VARCHAR(20)  NOT NULL,
        guild_id              VARCHAR(20)  NOT NULL,
        notifications_enabled BOOLEAN      NOT NULL DEFAULT true,
        UNIQUE(discord_user_id, guild_id)
      );

      CREATE INDEX IF NOT EXISTS idx_members_lookup      ON members(discord_user_id, guild_id);
      CREATE INDEX IF NOT EXISTS idx_events_user         ON events(discord_user_id, guild_id);
      CREATE INDEX IF NOT EXISTS idx_events_type         ON events(event_type);
      CREATE INDEX IF NOT EXISTS idx_members_status      ON members(guild_id, verification_status);
      CREATE INDEX IF NOT EXISTS idx_members_joined      ON members(guild_id, first_joined_at);
      CREATE INDEX IF NOT EXISTS idx_events_guild_type   ON events(guild_id, event_type, event_at);
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS guild_settings (
        guild_id VARCHAR(20) PRIMARY KEY,
        settings JSONB       NOT NULL DEFAULT '{}'
      );
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS verification_states (
        guild_id           VARCHAR(20)  NOT NULL,
        user_id            VARCHAR(20)  NOT NULL,
        step               VARCHAR(20)  NOT NULL DEFAULT 'NOT_STARTED',
        rules_agreed       BOOLEAN      NOT NULL DEFAULT false,
        selected_roles     JSONB        NOT NULL DEFAULT '{}',
        content_preference VARCHAR(20),
        intro              JSONB,
        previous_intro     JSONB,
        mod_message_id     VARCHAR(20),
        started_at         TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
        last_activity_at   TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
        PRIMARY KEY (guild_id, user_id)
      );
    `);

    // Additive column migrations — safe to run every time
    await client.query(`
      ALTER TABLE members             ADD COLUMN IF NOT EXISTS reminder_sent_at        TIMESTAMPTZ;
      ALTER TABLE members             ADD COLUMN IF NOT EXISTS reminders_stopped_at    TIMESTAMPTZ;
      ALTER TABLE members             ADD COLUMN IF NOT EXISTS reminders_snoozed_until TIMESTAMPTZ;
      ALTER TABLE members             ADD COLUMN IF NOT EXISTS snooze_reminder_sent_at TIMESTAMPTZ;
      ALTER TABLE guild_settings      ADD COLUMN IF NOT EXISTS config_overrides        JSONB NOT NULL DEFAULT '{}';
      ALTER TABLE guild_settings      ADD COLUMN IF NOT EXISTS panel                   JSONB NOT NULL DEFAULT '{}';
      ALTER TABLE verification_states ADD COLUMN IF NOT EXISTS edit_category_queue     JSONB;
      ALTER TABLE verification_states ADD COLUMN IF NOT EXISTS previous_selected_roles JSONB;
      ALTER TABLE verification_states ADD COLUMN IF NOT EXISTS status                  VARCHAR(20) NOT NULL DEFAULT 'ACTIVE';
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS verification_rejections (
        id               SERIAL PRIMARY KEY,
        guild_id         VARCHAR(20)  NOT NULL,
        discord_user_id  VARCHAR(20)  NOT NULL,
        rejection_no     INTEGER      NOT NULL,
        reason           TEXT         NOT NULL,
        reason_code      VARCHAR(30),
        rejected_by      VARCHAR(20),
        rejected_by_tag  VARCHAR(40),
        rejected_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
        submission       JSONB,
        log_message_ids  JSONB        NOT NULL DEFAULT '[]',
        outcome          VARCHAR(20)  NOT NULL DEFAULT 'OPEN',
        purged_at        TIMESTAMPTZ,
        UNIQUE (guild_id, discord_user_id, rejection_no)
      );

      CREATE INDEX IF NOT EXISTS idx_rejections_user ON verification_rejections(guild_id, discord_user_id);
      CREATE INDEX IF NOT EXISTS idx_rejections_mod  ON verification_rejections(guild_id, rejected_by, rejected_at);
      CREATE INDEX IF NOT EXISTS idx_rejections_at   ON verification_rejections(guild_id, rejected_at);
    `);

    await client.query(`
      ALTER TABLE verification_rejections ADD COLUMN IF NOT EXISTS reminded_at TIMESTAMPTZ;
    `);

    // Role check: members a mod chose to leave out of the role check / weekly report
    await client.query(`
      CREATE TABLE IF NOT EXISTS role_check_ignores (
        guild_id         VARCHAR(20)  NOT NULL,
        discord_user_id  VARCHAR(20)  NOT NULL,
        ignored_by       VARCHAR(20),
        ignored_by_tag   VARCHAR(40),
        ignored_at       TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
        PRIMARY KEY (guild_id, discord_user_id)
      );
      ALTER TABLE guild_settings ADD COLUMN IF NOT EXISTS role_check_weekly_at TIMESTAMPTZ;
    `);

    // Join attribution. join_sources = one row per join (which invite brought the member in);
    // invite_labels = mod-given names for invite codes; members.found_via = category of the intro
    // form's "How did you find our server?" answer (the answer itself stays encrypted in members.intro).
    await client.query(`
      CREATE TABLE IF NOT EXISTS join_sources (
        id               SERIAL PRIMARY KEY,
        guild_id         VARCHAR(20)  NOT NULL,
        discord_user_id  VARCHAR(20)  NOT NULL,
        joined_at        TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
        is_rejoin        BOOLEAN      NOT NULL DEFAULT false,
        source_type      VARCHAR(12)  NOT NULL,
        invite_code      VARCHAR(40),
        inviter_id       VARCHAR(20),
        inviter_tag      VARCHAR(40),
        channel_id       VARCHAR(20)
      );

      CREATE INDEX IF NOT EXISTS idx_join_sources_time ON join_sources(guild_id, joined_at);
      CREATE INDEX IF NOT EXISTS idx_join_sources_user ON join_sources(guild_id, discord_user_id);

      CREATE TABLE IF NOT EXISTS invite_labels (
        guild_id     VARCHAR(20)  NOT NULL,
        invite_code  VARCHAR(40)  NOT NULL,
        label        VARCHAR(40)  NOT NULL,
        set_by       VARCHAR(20),
        set_at       TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
        PRIMARY KEY (guild_id, invite_code)
      );

      ALTER TABLE members ADD COLUMN IF NOT EXISTS found_via VARCHAR(20);
    `);

    // Seasonal theme: current state + snapshot of what it changed, and the original images
    await client.query(`
      CREATE TABLE IF NOT EXISTS guild_themes (
        guild_id        VARCHAR(20)  PRIMARY KEY,
        theme           VARCHAR(30)  NOT NULL,
        status          VARCHAR(20)  NOT NULL DEFAULT 'OFF',
        snapshot        JSONB        NOT NULL DEFAULT '{}',
        changed_by      VARCHAR(20),
        changed_by_tag  VARCHAR(40),
        changed_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
        last_result     JSONB
      );
      CREATE TABLE IF NOT EXISTS guild_theme_blobs (
        guild_id  VARCHAR(20)  NOT NULL,
        blob_key  VARCHAR(30)  NOT NULL,
        mime      VARCHAR(40)  NOT NULL,
        data      BYTEA        NOT NULL,
        saved_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
        PRIMARY KEY (guild_id, blob_key)
      );
      ALTER TABLE guild_themes ADD COLUMN IF NOT EXISTS skipped_parts JSONB NOT NULL DEFAULT '[]';
      ALTER TABLE guild_themes ADD COLUMN IF NOT EXISTS hat_style     VARCHAR(20);
      ALTER TABLE guild_themes ADD COLUMN IF NOT EXISTS hat_placement JSONB;
    `);

    // Never fatal: a failed backfill must not stop the bot from starting
    await backfillRejectionsFromEvents(client).catch(err =>
      logger.warn('Rejection history backfill skipped: ' + err.message)
    );

    logger.info('Database tables initialized successfully');
  } finally {
    client.release();
  }
}

// One-time import of pre-existing REJECTED events (reason, mod, date; no submission content).
// Runs only while the table is empty — after the first real rejection is archived the
// events/rejections timestamps no longer line up, so a re-run would duplicate rows.
async function backfillRejectionsFromEvents(client) {
  const { rows } = await client.query('SELECT 1 FROM verification_rejections LIMIT 1');
  if (rows.length > 0) return;

  const inserted = await client.query(`
    INSERT INTO verification_rejections
      (guild_id, discord_user_id, rejection_no, reason, rejected_by, rejected_at)
    SELECT guild_id,
           discord_user_id,
           ROW_NUMBER() OVER (PARTITION BY guild_id, discord_user_id ORDER BY event_at, id),
           COALESCE(NULLIF(BTRIM(REGEXP_REPLACE(notes, '^Reason:\\s*', '', 'i')), ''), 'No reason recorded'),
           triggered_by,
           event_at
    FROM events
    WHERE event_type = 'REJECTED'
  `);
  if (inserted.rowCount === 0) return;

  await client.query(`
    UPDATE verification_rejections r
    SET outcome = 'APPROVED_LATER'
    FROM members m
    WHERE m.guild_id = r.guild_id
      AND m.discord_user_id = r.discord_user_id
      AND m.verification_status = 'VERIFIED'
      AND m.verified_at > r.rejected_at
      AND r.outcome = 'OPEN'
  `);
  logger.info(`Backfilled ${inserted.rowCount} past rejections from events`);
}

module.exports = { pool, initDb };
