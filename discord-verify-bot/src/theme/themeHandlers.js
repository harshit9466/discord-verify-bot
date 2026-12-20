// ============================================================
// THEME HANDLERS — mod panel 🎄 Theme button and the theme card's buttons
//
// Changing the server icon, banner and every channel name is a Manage Server level
// action, so this needs Manage Server or Administrator, not just the mod panel's
// Manage Roles. Otherwise a mod could change things through the bot that Discord
// wouldn't let them change themselves.
// ============================================================

const { MessageFlags, PermissionFlagsBits } = require('discord.js');
const logger = require('../utils/logger');
const { getGuildConfig } = require('../config/configManager');
const themeRepo  = require('../db/themeRepository');
const themeState = require('./themeState');
const service    = require('./themeService');
const view       = require('./themeView');

const EPHEMERAL = MessageFlags.Ephemeral;
const plan = require('./themePlan');
const { shrink } = require('./imageCompose');

// Draft hat placements while a mod uses the adjuster, per mod and server. Nothing here
// touches the server until Apply; a lost draft (restart, 30 min idle) just starts over.
const ADJUST_TTL_MS = 30 * 60 * 1000;
const PREVIEW_SIZE = 256;
const drafts = new Map();

function draftKey(guildId, userId) {
  return `${guildId}:${userId}`;
}

function getDraft(guildId, userId) {
  const d = drafts.get(draftKey(guildId, userId));
  if (!d || Date.now() - d.at > ADJUST_TTL_MS) return null;
  return d;
}
const DEFAULT_THEME = 'christmas';
// Editing the ephemeral card faster than this gains nothing and spends rate limit
const PROGRESS_EDIT_MS = 2500;

function canManageTheme(interaction) {
  return Boolean(
    interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild) ||
    interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)
  );
}

function guildOf(interaction, guildId) {
  return interaction.guild ?? interaction.client.guilds.cache.get(guildId);
}

async function buildCardFor(guild) {
  const row = await themeRepo.getTheme(guild.id);
  const status = themeState.get(guild.id).status;
  const pack = service.getPack(row?.theme ?? DEFAULT_THEME);
  const busy = service.isRunning(guild.id);
  const previewParts = status === themeState.STATUS.OFF && !busy ? await service.preview(guild, pack.key, row?.skipped_parts ?? []) : [];
  const renameWaitMin = row?.snapshot ? Math.ceil(service.renameWaitMs(row.snapshot) / 60_000) : 0;
  return view.buildCard({ guildId: guild.id, pack, row, status, previewParts, busy, renameWaitMin });
}

// Mod panel button: opens the card for the mod who pressed it
async function panel_openTheme(interaction, guildId) {
  if (!canManageTheme(interaction)) {
    return interaction.reply({ content: 'The theme changes the server icon, banner and channel names, so it needs **Manage Server**.', flags: EPHEMERAL });
  }
  await interaction.deferReply({ flags: EPHEMERAL });
  try {
    await interaction.editReply(await buildCardFor(guildOf(interaction, guildId)));
  } catch (err) {
    logger.error('Theme card failed:', { error: err.message, stack: err.stack });
    await interaction.editReply(view.buildError(guildId, 'Could not load the theme status. Press 🔄 Refresh, and if it keeps happening, check the bot logs.')).catch(() => {});
  }
}

async function postToLog(guild, text) {
  const config = getGuildConfig(guild.id);
  const channel = guild.channels.cache.get(config?.channels?.logChannelId);
  if (channel) await channel.send({ content: text, allowedMentions: { parse: [] } }).catch(() => {});
}

function progressReporter(interaction, pack, turningOn) {
  let last = 0;
  return step => {
    const now = Date.now();
    if (now - last < PROGRESS_EDIT_MS) return;
    last = now;
    interaction.editReply(view.buildWorking(pack, turningOn, step)).catch(() => {});
  };
}

async function runToggle(interaction, guildId, turningOn) {
  const guild = guildOf(interaction, guildId);
  await interaction.deferUpdate();
  const row = await themeRepo.getTheme(guildId);
  const pack = service.getPack(turningOn ? DEFAULT_THEME : row?.theme ?? DEFAULT_THEME);
  await interaction.editReply(view.buildWorking(pack, turningOn));

  const actor = { id: interaction.user.id, tag: interaction.user.tag };
  const onProgress = progressReporter(interaction, pack, turningOn);
  try {
    const outcome = turningOn
      ? await service.turnOn(guild, { actor, packKey: pack.key, onProgress })
      : await service.turnOff(guild, { actor, onProgress });
    const complete = outcome.complete ?? true;
    // The interaction token lasts 15 minutes; a very slow turn-off can outlive it,
    // which is why the result also goes to the log channel.
    const rowAfter = await themeRepo.getTheme(guildId).catch(() => null);
    await interaction.editReply(view.buildResult(guildId, pack, turningOn, outcome.results, complete, rowAfter?.skipped_parts ?? [], rowAfter?.hat_style)).catch(() => {});
    await postToLog(guild, view.buildLogText(pack, turningOn, actor.tag, outcome.results, complete));
  } catch (err) {
    const text = err instanceof service.ThemeError
      ? err.message
      : 'Something went wrong partway. Whatever changed so far is saved, so turning the theme off will still put it back. Check the bot logs.';
    if (!(err instanceof service.ThemeError)) logger.error('Theme toggle failed:', { error: err.message, stack: err.stack });
    await interaction.editReply(view.buildError(guildId, text)).catch(() => {});
  }
}

// verif:th:part:{part}:{on|off}:{guildId}
async function runPartToggle(interaction, parts) {
  const part    = parts[3];
  const enabled = parts[4] === 'on';
  const guildId = parts[5];
  const guild   = guildOf(interaction, guildId);
  const label   = service.PART_LABELS[part] ?? part;
  await interaction.deferUpdate();
  await interaction.editReply(view.buildPartWorking(label, enabled));
  const actor = { id: interaction.user.id, tag: interaction.user.tag };
  try {
    const outcome = await service.setPartEnabled(guild, part, enabled, { actor });
    const row = await themeRepo.getTheme(guildId).catch(() => null);
    await interaction.editReply(view.buildPartResult(guildId, outcome, themeState.get(guildId).status, row)).catch(() => {});
    await postToLog(guild, view.buildPartLogText(actor.tag, outcome));
  } catch (err) {
    const text = err instanceof service.ThemeError
      ? err.message
      : 'Something went wrong. Anything not put back yet is still recorded, so pressing the button again retries it. Check the bot logs.';
    if (!(err instanceof service.ThemeError)) logger.error('Theme part toggle failed:', { error: err.message, stack: err.stack });
    await interaction.editReply(view.buildError(guildId, text)).catch(() => {});
  }
}

// verif:th:hat:{guildId} select menu
async function runHatStyle(interaction, guildId) {
  const guild = guildOf(interaction, guildId);
  const styleKey = interaction.values?.[0];
  const pack = service.getPack(DEFAULT_THEME);
  const style = pack.hatStyles[styleKey];
  if (!style) return interaction.reply({ content: 'Unknown hat style.', flags: EPHEMERAL });
  await interaction.deferUpdate();
  await interaction.editReply(view.buildHatWorking(style));
  const actor = { id: interaction.user.id, tag: interaction.user.tag };
  try {
    const outcome = await service.setHatStyle(guild, styleKey, { actor });
    const row = await themeRepo.getTheme(guildId).catch(() => null);
    await interaction.editReply(view.buildHatResult(guildId, outcome, themeState.get(guildId).status, row)).catch(() => {});
    await postToLog(guild, [`🎅 Santa hat set to ${style.label.toLowerCase()} by ${actor.tag}`, ...outcome.results.map(r => `${r.label}: ${r.detail}`)].join('\n'));
  } catch (err) {
    const text = err instanceof service.ThemeError ? err.message : 'Could not redraw the hat. Nothing else changed. Check the bot logs.';
    if (!(err instanceof service.ThemeError)) logger.error('Theme redo hat failed:', { error: err.message, stack: err.stack });
    await interaction.editReply(view.buildError(guildId, text)).catch(() => {});
  }
}

async function renderAdjuster(interaction, guildId, draft, notice = null) {
  const png = await service.hatPreview(guildId, draft.styleKey, draft.placement);
  if (!png) {
    return interaction.editReply(view.buildError(guildId, 'The server\'s original icon is animated, so the hat can\'t be previewed or moved here. Turning the theme off and on draws it again.'));
  }
  const { pack } = await service.currentHat(guildId);
  return interaction.editReply(view.buildHatAdjuster(guildId, {
    previewPng: shrink(png, PREVIEW_SIZE),
    placement: draft.placement,
    styleLabel: pack.hatStyles[draft.styleKey]?.label ?? draft.styleKey,
    notice,
  }));
}

// verif:th:adj:{op}:{guildId}
async function runAdjust(interaction, op, guildId) {
  const guild = guildOf(interaction, guildId);
  await interaction.deferUpdate();
  try {
    if (op === 'back') {
      drafts.delete(draftKey(guildId, interaction.user.id));
      return interaction.editReply(await buildCardFor(guild));
    }

    let draft = getDraft(guildId, interaction.user.id);
    if (op === 'open' || op === 'reset' || !draft) {
      const current = await service.currentHat(guildId);
      if (!current.themeOn) return interaction.editReply(view.buildError(guildId, 'Turn the theme on first; the hat is adjusted on the live icon.'));
      const placement = op === 'reset' ? current.pack.hatStyles[current.styleKey].placement : current.placement;
      draft = { styleKey: current.styleKey, placement: { ...placement }, at: Date.now() };
      drafts.set(draftKey(guildId, interaction.user.id), draft);
      if (op === 'open' || op === 'reset') return renderAdjuster(interaction, guildId, draft);
    }

    if (op === 'apply') {
      await interaction.editReply(view.buildHatWorking({ label: 'your position' }));
      const actor = { id: interaction.user.id, tag: interaction.user.tag };
      const outcome = await service.adjustHat(guild, { actor, placement: draft.placement });
      drafts.delete(draftKey(guildId, interaction.user.id));
      const row = await themeRepo.getTheme(guildId).catch(() => null);
      await interaction.editReply(view.buildHatResult(guildId, outcome, themeState.get(guildId).status, row));
      await postToLog(guild, [`🎅 Santa hat moved by ${actor.tag}`, ...outcome.results.map(r => `${r.label}: ${r.detail}`)].join('\n'));
      return;
    }

    draft.placement = plan.moveHat(draft.placement, op);
    draft.at = Date.now();
    await renderAdjuster(interaction, guildId, draft);
  } catch (err) {
    const text = err instanceof service.ThemeError ? err.message : 'Could not update the hat preview. Nothing on the server changed. Check the bot logs.';
    if (!(err instanceof service.ThemeError)) logger.error('Theme hat adjuster failed:', { error: err.message, stack: err.stack });
    await interaction.editReply(view.buildError(guildId, text)).catch(() => {});
  }
}

async function handleButton(interaction, parts) {
  const action  = parts[2];
  const guildId = action === 'part' ? parts[5] : action === 'adj' ? parts[4] : parts[3];
  if (!canManageTheme(interaction)) {
    return interaction.reply({ content: 'The theme needs **Manage Server**.', flags: EPHEMERAL });
  }
  if (action === 'view') {
    await interaction.deferUpdate();
    try {
      await interaction.editReply(await buildCardFor(guildOf(interaction, guildId)));
    } catch (err) {
      logger.error('Theme card refresh failed:', { error: err.message, stack: err.stack });
      await interaction.editReply(view.buildError(guildId, 'Could not load the theme status. Try again in a moment.')).catch(() => {});
    }
  } else if (action === 'on') {
    await runToggle(interaction, guildId, true);
  } else if (action === 'off') {
    await runToggle(interaction, guildId, false);
  } else if (action === 'part') {
    await runPartToggle(interaction, parts);
  } else if (action === 'adj') {
    await runAdjust(interaction, parts[3], guildId);
  }
}

async function handleSelect(interaction, parts) {
  const guildId = parts[3];
  if (!canManageTheme(interaction)) {
    return interaction.reply({ content: 'The theme needs **Manage Server**.', flags: EPHEMERAL });
  }
  if (parts[2] === 'hat') await runHatStyle(interaction, guildId);
}

module.exports = { panel_openTheme, handleButton, handleSelect, canManageTheme };
