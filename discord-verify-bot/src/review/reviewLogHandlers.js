// ============================================================
// REVIEW LOG — /member, /review-log and the mod panel's 🔎 Search
//
// All three entry points end in the same result page (list + filter controls),
// whose state lives in reviewLogSession. Everything here is moderator-only.
// customId scheme:  verif:rl:<action>:<sessionId | view:guildId | guildId:userId>
// ============================================================

const { MessageFlags } = require('discord.js');
const logger = require('../utils/logger');
const { getGuildConfig } = require('../config/configManager');
const { isModerator } = require('../utils/permissions');
const memberRepo    = require('../db/memberRepository');
const rejectionRepo = require('../db/rejectionRepository');
const stateRepo     = require('../db/stateRepository');
const reviewRepo    = require('../db/reviewLogRepository');
const view = require('./reviewLogView');
const { createSession, getSession, emptyFilters } = require('./reviewLogSession');

const EPHEMERAL = MessageFlags.Ephemeral;
const SNOWFLAKE = /^\d{17,20}$/;
const DAY_MS    = 86400000;
const MEMBER_LOOKUP_TIMEOUT_MS = 5000;

const SEARCH = {
  rejected: reviewRepo.searchRejected,
  verified: reviewRepo.searchVerified,
  any:      reviewRepo.searchMembers,
};

// ---------------------------------------------------------------- input parsing

function parseIdOrName(raw) {
  const text = raw?.trim();
  if (!text) return { userId: null, name: null };
  const mention = text.match(/^<@!?(\d{17,20})>$/);
  if (mention) return { userId: mention[1], name: null };
  if (SNOWFLAKE.test(text)) return { userId: text, name: null };
  return { userId: null, name: text };
}

function parseDay(raw) {
  const text = raw?.trim();
  if (!text) return { value: null, valid: true };
  const date = /^\d{4}-\d{2}-\d{2}$/.test(text) ? new Date(`${text}T00:00:00.000Z`) : null;
  const valid = date && !isNaN(date) && date.toISOString().slice(0, 10) === text;
  return { value: valid ? date : null, valid: Boolean(valid) };
}

// `to` becomes an exclusive upper bound so the whole last day is included
function parseRange(fromText, toText) {
  const from = parseDay(fromText);
  const to   = parseDay(toText);
  if (!from.valid) return { error: '❌ “From” must be a real date like `2026-12-01` (UTC).' };
  if (!to.valid)   return { error: '❌ “To” must be a real date like `2026-12-31` (UTC).' };
  if (from.value && to.value && from.value > to.value) return { error: '❌ “From” is after “To”.' };
  return { from: from.value, to: to.value ? new Date(to.value.getTime() + DAY_MS) : null };
}

function filtersFromOptions(options) {
  const f = emptyFilters();
  f.userId        = options.getUser('member')?.id ?? null;
  const parsed    = parseIdOrName(options.getString('name'));
  f.userId        = f.userId ?? parsed.userId;
  f.name          = parsed.name;
  f.modId         = options.getUser('mod')?.id ?? null;
  f.reason        = options.getString('reason')?.trim() || null;
  f.reasonCode    = options.getString('preset');
  f.minRejections = options.getInteger('min_rejections');
  f.status        = options.getString('status');
  f.content       = options.getString('content');
  f.roleId        = options.getRole('role')?.id ?? null;

  const range = parseRange(options.getString('from'), options.getString('to'));
  if (range.error) return { error: range.error };
  if (range.from || range.to) {
    f.period = 'custom';
    f.from   = range.from;
    f.to     = range.to;
  } else {
    f.period = options.getString('period') ?? 'all';
  }
  return { filters: f };
}

// Relative periods are resolved at query time so a result page re-run later stays "last 7 days"
function effectiveFilters(f) {
  if (f.period === 'all' || f.period === 'custom') return f;
  return { ...f, from: new Date(Date.now() - Number(f.period) * DAY_MS), to: null };
}

// ---------------------------------------------------------------- rendering

// The DB only knows moderator ids (and a tag for rejections made after archiving started — rows
// imported from old events have none), while names live in Discord. Members missing from the cache
// are looked up in ONE batched fetch; anyone who has since left the server falls back to their user
// profile. A bare id is the last resort.
async function labelModerators(guild, mods) {
  const missing = mods.filter(m => !guild?.members.cache.has(m.id)).map(m => m.id);
  if (guild && missing.length > 0) {
    await guild.members.fetch({ user: missing, time: MEMBER_LOOKUP_TIMEOUT_MS }).catch(() => {});
  }

  return Promise.all(mods.map(async (m) => {
    const member = guild?.members.cache.get(m.id);
    if (member) return { id: m.id, count: m.count, label: member.displayName };

    const user = m.tag ? null : await guild?.client?.users.fetch(m.id).catch(() => null);
    return { id: m.id, count: m.count, label: m.tag ?? user?.globalName ?? user?.username ?? m.id };
  }));
}

async function renderResults(session, guild) {
  const result = await SEARCH[session.view](session.guildId, effectiveFilters(session.filters), session.page);
  session.page = result.page;

  const mods = session.view === 'any'
    ? []
    : await reviewRepo.getModeratorOptions(session.guildId, session.view).catch(() => []);
  const modOptions = await labelModerators(guild, mods);

  return {
    embeds:     [view.buildListEmbed(session.view, result, session.filters)],
    components: view.buildListComponents(session.id, session.view, result, session.filters, modOptions),
  };
}

async function loadDossier(interaction, guildId, userId) {
  const guild = interaction.guild ?? interaction.client.guilds.cache.get(guildId);

  const [member, rejections, events, state, user, guildMember] = await Promise.all([
    memberRepo.findMember(userId, guildId).catch(err => {
      logger.warn(`Dossier: could not read member ${userId}: ${err.message}`);
      return null;
    }),
    rejectionRepo.getRejectionsForMember(guildId, userId).catch(() => []),
    reviewRepo.getMemberEvents(guildId, userId).catch(() => []),
    stateRepo.getState(guildId, userId).catch(() => null),
    interaction.client.users.cache.get(userId) ?? interaction.client.users.fetch(userId).catch(() => null),
    guild?.members.fetch(userId).catch(() => null),
  ]);

  if (!member && rejections.length === 0 && events.length === 0) {
    return { content: `No record of <@${userId}> (\`${userId}\`) in the verification database.` };
  }

  return {
    embeds: [view.buildDossierEmbed({ userId, member, rejections, events, state, user, inGuild: Boolean(guildMember) })],
    components: view.buildDossierComponents(guildId, userId, {
      rejectionCount:        rejections.length,
      hasApprovedSubmission: member?.verification_status === 'VERIFIED' && Boolean(member.intro?.displayName),
    }),
  };
}

// ---------------------------------------------------------------- shared plumbing

async function safe(interaction, label, fn) {
  try {
    await fn();
  } catch (err) {
    logger.error(`Review log ${label} failed:`, { error: err.message, stack: err.stack });
    const payload = { content: '❌ Something went wrong while searching. Please try again.', flags: EPHEMERAL };
    if (interaction.deferred && !interaction.replied) {
      await interaction.editReply({ content: payload.content, embeds: [], components: [] }).catch(() => {});
    } else if (interaction.deferred || interaction.replied) {
      await interaction.followUp(payload).catch(() => {});
    } else {
      await interaction.reply(payload).catch(() => {});
    }
  }
}

function denyUnlessMod(interaction) {
  if (isModerator(interaction)) return false;
  interaction.reply({ content: 'Search is for moderators only.', flags: EPHEMERAL }).catch(() => {});
  return true;
}

// Resolves the caller's search session, or answers the interaction and returns null
async function resolveSession(interaction, sid) {
  const session = getSession(sid);
  if (!session) {
    await interaction.update({
      content: '⌛ This search expired — run `/review-log` again or use 🔎 Search on the mod panel.',
      embeds: [], components: [],
    });
    return null;
  }
  if (session.ownerId !== interaction.user.id) {
    await interaction.reply({ content: 'This search belongs to another moderator — start your own.', flags: EPHEMERAL });
    return null;
  }
  return session;
}

async function startSearch(interaction, viewName, filters) {
  const session = createSession({ guildId: interaction.guildId, ownerId: interaction.user.id, view: viewName, filters });
  await interaction.deferReply({ flags: EPHEMERAL });
  const guild = interaction.guild ?? interaction.client.guilds.cache.get(interaction.guildId);
  await interaction.editReply(await renderResults(session, guild));
}

async function openDossier(interaction, userId) {
  await interaction.deferReply({ flags: EPHEMERAL });
  await interaction.editReply(await loadDossier(interaction, interaction.guildId, userId));
}

async function refresh(interaction, session) {
  await interaction.deferUpdate();
  const guild = interaction.guild ?? interaction.client.guilds.cache.get(session.guildId);
  await interaction.editReply(await renderResults(session, guild));
}

// ---------------------------------------------------------------- slash commands

async function cmd_reviewLog(interaction) {
  if (!interaction.guildId) {
    return interaction.reply({ content: 'Use this command inside the server.', flags: EPHEMERAL });
  }
  if (denyUnlessMod(interaction)) return;

  await safe(interaction, '/review-log', async () => {
    const { filters, error } = filtersFromOptions(interaction.options);
    if (error) return interaction.reply({ content: error, flags: EPHEMERAL });
    await startSearch(interaction, interaction.options.getSubcommand(), filters);
  });
}

async function cmd_member(interaction) {
  if (!interaction.guildId) {
    return interaction.reply({ content: 'Use this command inside the server.', flags: EPHEMERAL });
  }
  if (denyUnlessMod(interaction)) return;

  await safe(interaction, '/member', async () => {
    const picked = interaction.options.getUser('member');
    const parsed = parseIdOrName(interaction.options.getString('search'));

    if (!picked && !parsed.userId && !parsed.name) {
      return interaction.reply({ content: 'Pick a `member`, or type a `search` (name, username or user ID).', flags: EPHEMERAL });
    }

    const directId = picked?.id ?? parsed.userId;
    if (directId) return openDossier(interaction, directId);

    const result = await reviewRepo.searchMembers(interaction.guildId, { ...emptyFilters(), name: parsed.name }, 0);
    if (result.total === 1) return openDossier(interaction, result.rows[0].userId);

    await startSearch(interaction, 'any', { ...emptyFilters(), name: parsed.name });
  });
}

// ---------------------------------------------------------------- mod panel button

async function panel_openLauncher(interaction, guildId) {
  await interaction.reply({
    embeds:     [view.buildLauncherEmbed()],
    components: view.buildLauncherComponents(guildId),
    flags:      EPHEMERAL,
  });
}

// ---------------------------------------------------------------- component routing

async function handleButton(interaction, parts) {
  if (denyUnlessMod(interaction)) return;
  const action = parts[2];

  await safe(interaction, `button ${action}`, async () => {
    if (action === 'latest') {
      return startSearch(interaction, parts[3], emptyFilters());
    }
    if (action === 'approved') {
      return showApprovedSubmission(interaction, parts[3], parts[4]);
    }

    const session = await resolveSession(interaction, parts[3]);
    if (!session) return;

    if (action === 'filters') {
      return interaction.showModal(view.buildFiltersModal(session.id, session.view, session.filters));
    }
    if (action === 'next')  session.page += 1;
    if (action === 'prev')  session.page = Math.max(0, session.page - 1);
    if (action === 'reset') { session.filters = emptyFilters(); session.page = 0; }
    await refresh(interaction, session);
  });
}

async function handleSelect(interaction, parts) {
  if (denyUnlessMod(interaction)) return;
  const action = parts[2];
  const value  = interaction.values[0];

  await safe(interaction, `select ${action}`, async () => {
    if (action === 'launch') {
      return interaction.showModal(view.buildStartModal(value, parts[3]));
    }

    const session = await resolveSession(interaction, parts[3]);
    if (!session) return;

    if (action === 'pick') return openDossier(interaction, value);

    const f = session.filters;
    if (action === 'period')  { f.period = value; f.from = null; f.to = null; }
    if (action === 'status')  f.status  = value === 'any' ? null : value;
    if (action === 'content') f.content = value === 'any' ? null : value;
    if (action === 'mod')     f.modId   = value === 'any' ? null : value;
    session.page = 0;
    await refresh(interaction, session);
  });
}

async function handleModal(interaction, parts) {
  if (denyUnlessMod(interaction)) return;
  const action = parts[2];

  await safe(interaction, `modal ${action}`, async () => {
    if (action === 'start') {
      const viewName = parts[3];
      const { userId, name } = parseIdOrName(interaction.fields.getTextInputValue('name'));
      const reason = viewName === 'rejected' ? interaction.fields.getTextInputValue('reason').trim() || null : null;
      return startSearch(interaction, viewName, { ...emptyFilters(), userId, name, reason });
    }

    if (action === 'filtersubmit') {
      const session = getSession(parts[3]);
      if (!session || session.ownerId !== interaction.user.id) {
        return interaction.reply({ content: '⌛ This search expired — start a new one.', flags: EPHEMERAL });
      }
      return applyFiltersModal(interaction, session);
    }
  });
}

async function applyFiltersModal(interaction, session) {
  const get = (id) => interaction.fields.getTextInputValue(id).trim();

  const range = parseRange(get('from'), get('to'));
  if (range.error) return interaction.reply({ content: range.error, flags: EPHEMERAL });

  const minRaw = get('min');
  const min    = minRaw ? Number(minRaw) : null;
  if (minRaw && !(/^\d{1,2}$/.test(minRaw) && min >= 1)) {
    return interaction.reply({ content: '❌ “Min rejections” must be a whole number from 1 to 99.', flags: EPHEMERAL });
  }

  const f = session.filters;
  const { userId, name } = parseIdOrName(get('name'));
  f.userId = userId;
  f.name   = name;
  if (session.view === 'rejected') f.reason = get('reason') || null;
  f.minRejections = min;

  if (range.from || range.to) {
    f.period = 'custom';
    f.from   = range.from;
    f.to     = range.to;
  } else if (f.period === 'custom') {
    f.period = 'all';
    f.from = f.to = null;
  }

  session.page = 0;
  await refresh(interaction, session);
}

async function showApprovedSubmission(interaction, guildId, userId) {
  const member = await memberRepo.findMember(userId, guildId);
  if (!member || member.verification_status !== 'VERIFIED' || !member.intro?.displayName) {
    return interaction.reply({ content: 'No approved submission is stored for this member.', flags: EPHEMERAL });
  }
  const user = interaction.client.users.cache.get(userId) ?? await interaction.client.users.fetch(userId).catch(() => null);
  await interaction.reply({
    embeds: [view.buildApprovedSubmissionEmbed(member, getGuildConfig(guildId), user)],
    flags:  EPHEMERAL,
  });
}

module.exports = { cmd_member, cmd_reviewLog, panel_openLauncher, handleButton, handleSelect, handleModal, labelModerators };
