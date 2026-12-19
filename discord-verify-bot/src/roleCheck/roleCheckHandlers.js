// ============================================================
// ROLE CHECK — mod panel 🩹 Role Check, the weekly report, and the ignored list
// Everything here is moderator-only.
// ============================================================

const { MessageFlags } = require('discord.js');
const logger = require('../utils/logger');
const { getGuildConfig } = require('../config/configManager');
const { isModerator } = require('../utils/permissions');
const settingsRepo  = require('../db/settingsRepository');
const eventRepo     = require('../db/eventRepository');
const roleCheckRepo = require('../db/roleCheckRepository');
const view = require('./roleCheckView');
const { scanGuild, restoreMembers, rolesToRestore } = require('./roleCheckScan');
const { getWeeklySchedule } = require('./roleCheckSchedule');
const { createSession, getSession } = require('./roleCheckSession');

const EPHEMERAL = MessageFlags.Ephemeral;

function guildOf(interaction, guildId) {
  return interaction.guild ?? interaction.client.guilds.cache.get(guildId);
}

function denyUnlessMod(interaction) {
  if (isModerator(interaction)) return false;
  interaction.reply({ content: 'Role Check is for moderators only.', flags: EPHEMERAL }).catch(() => {});
  return true;
}

async function safe(interaction, label, fn) {
  try {
    await fn();
  } catch (err) {
    logger.error(`Role check ${label} failed:`, { error: err.message, stack: err.stack });
    const content = '❌ Something went wrong with the role check. Please try again.';
    if (interaction.deferred || interaction.replied) {
      await interaction.followUp({ content, flags: EPHEMERAL }).catch(() => {});
    } else {
      await interaction.reply({ content, flags: EPHEMERAL }).catch(() => {});
    }
  }
}

async function resolveSession(interaction, sid) {
  const session = getSession(sid);
  if (!session) {
    await interaction.update({ content: '⌛ This role check expired — open 🩹 Role Check on the mod panel again.', embeds: [], components: [] });
    return null;
  }
  if (session.ownerId !== interaction.user.id) {
    await interaction.reply({ content: 'This role check belongs to another moderator — open your own from the mod panel.', flags: EPHEMERAL });
    return null;
  }
  return session;
}

async function currentSettings(guildId) {
  const config = getGuildConfig(guildId);
  const dbSettings = await settingsRepo.getVerifSettings(guildId).catch(() => null);
  return dbSettings ?? config?.verificationSettings ?? {};
}

async function saveSettings(guildId, updated) {
  await settingsRepo.saveVerifSettings(guildId, updated);
  const config = getGuildConfig(guildId);
  if (config) config.verificationSettings = updated;
}

async function runScan(session, guild) {
  const config = getGuildConfig(session.guildId);
  const scan = await scanGuild(guild, config, { days: session.days });
  session.scan = { ...scan, at: Date.now() };
  session.page = 0;
  session.selected = new Set();
}

function findFinding(session, userId) {
  return session.scan?.findings.find(f => f.userId === userId) ?? null;
}

// Drops members that were just handled from the open list (a rescan shows the live state)
function dropFromList(session, userIds) {
  const gone = new Set(userIds);
  session.scan.findings = session.scan.findings.filter(f => !gone.has(f.userId));
  for (const id of gone) session.selected.delete(id);
}

async function doRestore(interaction, session, userIds, pick = {}) {
  await interaction.deferUpdate();
  const guild  = guildOf(interaction, session.guildId);
  const config = getGuildConfig(session.guildId);
  const modTag = interaction.user.tag;

  const result = await restoreMembers(guild, config, userIds, {
    mode: session.mode,
    pick,
    modTag,
    onRestored: (userId, roleIds) => eventRepo.logEvent(userId, session.guildId, 'ROLES_RESTORED', {
      triggeredBy: interaction.user.id,
      notes: `Role check (${session.mode}): ${roleIds.join(',')}`,
    }).catch(() => {}),
  });
  logger.info(`Role check restore by ${modTag} in ${session.guildId}: restored=${result.restored.length} roles=${result.rolesAdded} nothing=${result.nothing.length} left=${result.left.length} failed=${result.failed.length}`);

  dropFromList(session, [...result.restored, ...result.nothing, ...result.left]);
  session.pickUserId = null;
  session.pickRoles = null;
  const results = view.buildResults(session, guild);
  await interaction.editReply({ ...results, content: view.buildRestoreSummary(result) });
}

// ---------------------------------------------------------------- entry points

async function panel_openLauncher(interaction, guildId) {
  const session = createSession({ guildId, ownerId: interaction.user.id });
  const schedule = getWeeklySchedule(await currentSettings(guildId));
  await interaction.reply({ ...view.buildLauncher(session, schedule), flags: EPHEMERAL });
}

// "Open report" on the weekly post: a fresh check of the last week for the mod who pressed it
async function openWeeklyReport(interaction, guildId) {
  await interaction.deferReply({ flags: EPHEMERAL });
  const session = createSession({ guildId, ownerId: interaction.user.id, days: 7, mode: 'all' });
  await runScan(session, guildOf(interaction, guildId));
  await interaction.editReply(view.buildResults(session, guildOf(interaction, guildId)));
}

// ---------------------------------------------------------------- routing

async function handleButton(interaction, parts) {
  if (denyUnlessMod(interaction)) return;
  const action = parts[2];

  await safe(interaction, `button ${action}`, async () => {
    if (action === 'weekly') return openWeeklyReport(interaction, parts[3]);

    const session = await resolveSession(interaction, parts[3]);
    if (!session) return;
    const guild = guildOf(interaction, session.guildId);

    switch (action) {
      case 'home': {
        const schedule = getWeeklySchedule(await currentSettings(session.guildId));
        return interaction.update({ content: '', ...view.buildLauncher(session, schedule) });
      }
      case 'scan':
        await interaction.deferUpdate();
        await runScan(session, guild);
        return interaction.editReply(view.buildResults(session, guild));
      case 'results':
        session.pickUserId = null;
        session.pickRoles = null;
        return interaction.update(view.buildResults(session, guild));
      case 'prev':
      case 'next':
        session.page = Math.max(0, session.page + (action === 'next' ? 1 : -1));
        return interaction.update(view.buildResults(session, guild));
      case 'togglemode':
        session.mode = session.mode === 'all' ? 'core' : 'all';
        session.page = 0;
        return interaction.update(view.buildResults(session, guild));
      case 'restoresel': {
        const ids = view.visibleFindings(session)
          .filter(f => session.selected.has(f.userId) && rolesToRestore(f, session.mode).length)
          .map(f => f.userId);
        return doRestore(interaction, session, ids);
      }
      case 'restoreall': {
        const count = view.visibleFindings(session).filter(f => rolesToRestore(f, session.mode).length).length;
        return interaction.update(view.buildConfirmAll(session, count));
      }
      case 'restoreallyes': {
        const ids = view.visibleFindings(session).filter(f => rolesToRestore(f, session.mode).length).map(f => f.userId);
        return doRestore(interaction, session, ids);
      }
      case 'pick': {
        const finding = findFinding(session, [...session.selected][0]);
        if (!finding) return interaction.update(view.buildResults(session, guild));
        session.pickUserId = finding.userId;
        session.pickRoles = null;
        return interaction.update(view.buildPick(session, finding, guild));
      }
      case 'pickdo': {
        const finding = findFinding(session, session.pickUserId);
        if (!finding) return interaction.update(view.buildResults(session, guild));
        const roles = session.pickRoles ?? rolesToRestore(finding, session.mode);
        return doRestore(interaction, session, [finding.userId], { [finding.userId]: roles });
      }
      case 'ignore': {
        const ids = [...session.selected];
        await roleCheckRepo.ignoreMembers(session.guildId, ids, interaction.user.id, interaction.user.tag);
        logger.info(`Role check: ${interaction.user.tag} ignored ${ids.length} member(s) in ${session.guildId}`);
        dropFromList(session, ids);
        session.scan.ignored += ids.length;
        return interaction.update({ ...view.buildResults(session, guild), content: `🙈 ${ids.length} member${ids.length === 1 ? '' : 's'} moved to the ignored list.` });
      }
      case 'ignored':
        await interaction.deferUpdate();
        session.ignored = await roleCheckRepo.getIgnored(session.guildId);
        session.ignoredPage = 0;
        session.ignoredSelected = new Set();
        return interaction.editReply(view.buildIgnored(session));
      case 'igprev':
      case 'ignext':
        session.ignoredPage = Math.max(0, session.ignoredPage + (action === 'ignext' ? 1 : -1));
        return interaction.update(view.buildIgnored(session));
      case 'unignore': {
        const ids = [...session.ignoredSelected];
        await roleCheckRepo.unignoreMembers(session.guildId, ids);
        logger.info(`Role check: ${interaction.user.tag} un-ignored ${ids.length} member(s) in ${session.guildId}`);
        session.ignored = session.ignored.filter(r => !session.ignoredSelected.has(r.discord_user_id));
        session.ignoredSelected = new Set();
        return interaction.update({ ...view.buildIgnored(session), content: `↩ ${ids.length} member${ids.length === 1 ? '' : 's'} will be checked again from the next run.` });
      }
      case 'weeklycfg': {
        const schedule = getWeeklySchedule(await currentSettings(session.guildId));
        return interaction.update(view.buildWeeklySettings(session, schedule));
      }
    }
  });
}

async function handleSelect(interaction, parts) {
  if (denyUnlessMod(interaction)) return;
  const action = parts[2];

  await safe(interaction, `select ${action}`, async () => {
    const session = await resolveSession(interaction, parts[3]);
    if (!session) return;
    const guild  = guildOf(interaction, session.guildId);
    const values = interaction.values;

    switch (action) {
      case 'days':
      case 'mode': {
        if (action === 'days') session.days = Number(values[0]);
        else session.mode = values[0] === 'core' ? 'core' : 'all';
        const schedule = getWeeklySchedule(await currentSettings(session.guildId));
        return interaction.update(view.buildLauncher(session, schedule));
      }
      case 'sel': {
        // The menu only holds this page: replace this page's picks, keep other pages' picks
        const pageIds = interaction.component.options.map(o => o.value);
        for (const id of pageIds) session.selected.delete(id);
        for (const id of values) session.selected.add(id);
        return interaction.update(view.buildResults(session, guild));
      }
      case 'pickroles': {
        session.pickRoles = [...values];
        const finding = findFinding(session, session.pickUserId);
        if (!finding) return interaction.update(view.buildResults(session, guild));
        return interaction.update(view.buildPick(session, finding, guild));
      }
      case 'igsel': {
        const pageIds = interaction.component.options.map(o => o.value);
        for (const id of pageIds) session.ignoredSelected.delete(id);
        for (const id of values) session.ignoredSelected.add(id);
        return interaction.update(view.buildIgnored(session));
      }
      case 'wday':
      case 'whour': {
        const current = await currentSettings(session.guildId);
        const key = action === 'wday' ? 'roleCheckWeeklyDay' : 'roleCheckWeeklyHour';
        const updated = { ...current, [key]: Number(values[0]) };
        await saveSettings(session.guildId, updated);
        logger.info(`Role check weekly ${key}=${values[0]} set by ${interaction.user.tag} in ${session.guildId}`);
        return interaction.update(view.buildWeeklySettings(session, getWeeklySchedule(updated)));
      }
    }
  });
}

module.exports = { panel_openLauncher, handleButton, handleSelect };
