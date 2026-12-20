// ============================================================
// THEME SERVICE — turns a seasonal theme on and off for one guild
//
// Turn on:  every original value is written to the snapshot BEFORE it is changed,
//           and the snapshot is saved as the run goes, so a crash mid-way can still be undone.
// Turn off: only values that still hold what the theme set are put back. Anything a mod
//           changed by hand while the theme was on is left alone and counted as "kept".
// Parts the server can't have (no boosts, missing bot permission, no free slots) are
// skipped and reported; one failing part never stops the others.
// ============================================================

const fs = require('fs');
const { AuditLogEvent, ChannelType, PermissionFlagsBits } = require('discord.js');
const logger = require('../utils/logger');
const themeRepo = require('../db/themeRepository');
const themeState = require('./themeState');
const { STATUS } = themeState;
const plan = require('./themePlan');
const { addSantaHat, addSnowfall } = require('./imageCompose');

const PACKS = require('./packs');

// Pauses between edits keep a big server well under Discord's rate limits.
// discord.js still waits out any 429 on its own, so these only smooth the flow.
const CHANNEL_PAUSE_MS = 700;
const ROLE_PAUSE_MS    = 250;
const SAVE_EVERY       = 5;
// Discord lets a channel be renamed twice per 10 minutes
const RENAME_WINDOW_MS = 10 * 60 * 1000;

const CHANNEL_KIND = {
  [ChannelType.GuildText]:         'text',
  [ChannelType.GuildAnnouncement]: 'text',
  [ChannelType.GuildForum]:        'text',
  [ChannelType.GuildMedia]:        'text',
  [ChannelType.GuildVoice]:        'voice',
  [ChannelType.GuildStageVoice]:   'voice',
  [ChannelType.GuildCategory]:     'category',
};

const PART_LABELS = {
  botLook:  '🤖 Bot nickname and server avatar',
  icon:     '🖼️ Server icon',
  banner:   '🏞️ Server banner',
  roles:    '🎨 Role colors and icons',
  emoji:    '😀 Christmas emoji',
  sound:    '🔔 Jingle Bells soundboard sound',
  channels: '#️⃣ Channel and category names',
};
const APPLY_ORDER = ['botLook', 'icon', 'banner', 'roles', 'emoji', 'sound', 'channels'];

// Parts a mod can switch off on their own; the rest only go on and off with the whole theme
const TOGGLABLE_PARTS = ['roles'];
const SKIPPED_BY_MOD = 'switched off by a mod for this server';

const running = new Set();

function applySteps(guild, pack, snapshot, reason, save, onProgress, hat = {}) {
  return {
    botLook:  () => applyBotLook(guild, pack, snapshot, reason, hat.style),
    icon:     () => applyIcon(guild, pack, snapshot, reason, hat.style, hat.placement),
    banner:   () => applyBanner(guild, pack, snapshot, reason),
    roles:    () => applyRoles(guild, pack, snapshot, reason, save),
    emoji:    () => applyEmoji(guild, pack, snapshot, reason),
    sound:    () => applySound(guild, pack, snapshot, reason),
    channels: () => applyChannels(guild, pack, snapshot, reason, save, onProgress),
  };
}

function revertSteps(guild, snapshot, reason, save, onProgress) {
  return {
    channels: () => revertChannels(guild, snapshot, reason, save, onProgress),
    sound:    () => revertSound(guild, snapshot, reason),
    emoji:    () => revertEmoji(guild, snapshot, reason),
    roles:    () => revertRoles(guild, snapshot, reason, save),
    banner:   () => revertImage(guild, snapshot, 'banner', reason),
    icon:     () => revertImage(guild, snapshot, 'icon', reason),
    botLook:  () => revertBotLook(guild, snapshot, reason),
  };
}

// Claims the guild before the first await, so two mods pressing at once can't both start
async function claimAndLoad(guildId) {
  if (running.has(guildId)) throw new ThemeError('A theme change is already running for this server.');
  running.add(guildId);
  try {
    return await themeRepo.getTheme(guildId);
  } catch (err) {
    running.delete(guildId);
    throw err;
  }
}

class ThemeError extends Error {}

const sleep = ms => new Promise(r => setTimeout(r, ms));

function getPack(key) {
  return PACKS[key] ?? null;
}

function botCan(guild, ...flags) {
  const me = guild.members.me;
  return Boolean(me && flags.some(f => me.permissions.has(f)));
}

async function download(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`Image download failed (${res.status})`);
  return Buffer.from(await res.arrayBuffer());
}

function isAnimated(hash) {
  return typeof hash === 'string' && hash.startsWith('a_');
}

function result(part, status, detail) {
  return { part, label: PART_LABELS[part], status, detail };
}

function friendlyError(err) {
  if (/AVATAR_RATE_LIMIT/.test(err?.message ?? '')) return 'Discord only lets the bot change its avatar a few times in a short while; try again in about 10 minutes';
  if (err?.code === 50013) return 'the bot is missing a permission for this';
  if (err?.code === 50035) return 'Discord refused the new value';
  if (err?.code === 30008) return 'the server has no free emoji slots';
  return err?.message ? err.message.slice(0, 150) : 'unknown error';
}

// ---------------------------------------------------------------------------
// Startup: load every guild's state into memory. A run that was cut off by a restart
// is treated as ON, so mods can turn it off and everything recorded so far is undone.
// ---------------------------------------------------------------------------
async function loadAll() {
  const rows = await themeRepo.getAllThemes();
  for (const row of rows) {
    let status = row.status;
    if (status === STATUS.APPLYING || status === STATUS.REVERTING) {
      logger.warn(`Theme run for guild ${row.guild_id} was interrupted (${status}); marking it ON so it can be turned off`);
      status = STATUS.ON;
      await themeRepo.setStatus(row.guild_id, status).catch(() => {});
    }
    themeState.set(row.guild_id, { theme: row.theme, status });
  }
}

// ---------------------------------------------------------------------------
// Preview: what turning the theme on would do on this server right now
// ---------------------------------------------------------------------------
async function preview(guild, packKey = 'christmas', skippedParts = []) {
  const pack = getPack(packKey);
  const features = new Set(guild.features);
  const tier = guild.premiumTier ?? 0;
  const parts = [];
  const add = (part, ok, detail) => parts.push({ part, label: PART_LABELS[part], ok, detail });

  add('botLook', true, botCan(guild, PermissionFlagsBits.ChangeNickname)
    ? `nickname "${pack.nicknamePrefix}…" and a santa hat on the bot's avatar in this server only`
    : 'santa hat on the bot\'s avatar in this server only (nickname skipped: bot lacks Change Nickname)');

  const canGuild = botCan(guild, PermissionFlagsBits.ManageGuild);
  add('icon', canGuild, canGuild ? (guild.icon ? 'santa hat on the current icon' : 'festive icon (server has none now)') : 'bot lacks Manage Server');
  if (!features.has('BANNER')) add('banner', false, 'needs boost level 2');
  else add('banner', canGuild, canGuild ? (guild.banner ? 'snowfall over the current banner' : 'festive banner (server has none now)') : 'bot lacks Manage Server');

  if (!botCan(guild, PermissionFlagsBits.ManageRoles)) {
    add('roles', false, 'bot lacks Manage Roles');
  } else {
    const changes = plan.planRoleChanges(roleInfos(guild), pack, roleFeatures(guild));
    const recolored = changes.filter(c => c.after.colors).length;
    const iconed = changes.filter(c => c.after.unicodeEmoji).length;
    const notes = [];
    notes.push(`${recolored} colored role${recolored === 1 ? '' : 's'} turn ${features.has('ENHANCED_ROLE_COLORS') ? 'red/green/gold gradients' : 'red, green and gold'}`);
    if (features.has('ROLE_ICONS')) notes.push(`${iconed} hoisted role${iconed === 1 ? '' : 's'} get an icon like 🎅`);
    else notes.push('role icons skipped: need boost level 2');
    add('roles', recolored + iconed > 0, notes.join('; '));
  }

  const canExpr = botCan(guild, PermissionFlagsBits.CreateGuildExpressions, PermissionFlagsBits.ManageGuildExpressions);
  if (!canExpr) {
    add('emoji', false, 'bot lacks Create Expressions');
    add('sound', false, 'bot lacks Create Expressions');
  } else {
    const usedEmoji = guild.emojis.cache.filter(e => !e.animated && !e.managed).size;
    const freeEmoji = plan.freeSlots(plan.EMOJI_SLOTS, tier, usedEmoji);
    const want = pack.assets.emoji.length;
    add('emoji', freeEmoji > 0, freeEmoji >= want ? `${want} emoji like :xmas_tree:` : freeEmoji > 0 ? `${freeEmoji} of ${want} emoji (only ${freeEmoji} free slots)` : 'no free emoji slots');
    const sounds = await guild.soundboardSounds.fetch().catch(() => null);
    const freeSound = sounds ? plan.freeSlots(plan.SOUNDBOARD_SLOTS, tier, sounds.size) : 0;
    add('sound', freeSound > 0, freeSound > 0 ? 'a 4-second "Jingle Bells" sound' : sounds ? 'no free soundboard slots' : 'could not read the soundboard');
  }

  if (!botCan(guild, PermissionFlagsBits.ManageChannels)) {
    add('channels', false, 'bot lacks Manage Channels');
  } else {
    const all = themableChannels(guild);
    const ok = all.filter(c => c.manageable && plan.themedChannelName(CHANNEL_KIND[c.type], c.name, pack));
    const examples = Object.values(pack.channelPrefix).map(p => `"${p}…"`).join(', ');
    add('channels', ok.length > 0, `${ok.length} of ${all.length} get a prefix like ${examples}${ok.length < all.length ? ' (the rest are hidden from the bot)' : ''}`);
  }
  const skippedByMod = new Set(skippedParts);
  return parts.map(p => (skippedByMod.has(p.part) ? { ...p, ok: false, detail: SKIPPED_BY_MOD } : p));
}

function roleFeatures(guild) {
  const f = new Set(guild.features);
  return { enhancedColors: f.has('ENHANCED_ROLE_COLORS'), roleIcons: f.has('ROLE_ICONS') };
}

function roleInfos(guild) {
  return guild.roles.cache
    .filter(r => r.id !== guild.id)
    .map(r => ({
      id: r.id,
      position: r.position,
      managed: r.managed,
      editable: r.editable,
      hoist: r.hoist,
      colors: r.colors,
      icon: r.icon,
      unicodeEmoji: r.unicodeEmoji,
    }));
}

function themableChannels(guild) {
  return [...guild.channels.cache.values()]
    .filter(c => CHANNEL_KIND[c.type])
    .sort((a, b) => a.rawPosition - b.rawPosition);
}

// ---------------------------------------------------------------------------
// Turn on
// ---------------------------------------------------------------------------
async function turnOn(guild, { actor, packKey = 'christmas', onProgress = () => {} }) {
  const pack = getPack(packKey);
  if (!pack) throw new ThemeError(`Unknown theme "${packKey}".`);
  const row = await claimAndLoad(guild.id);
  if (row && row.status !== STATUS.OFF) {
    running.delete(guild.id);
    throw new ThemeError(`The ${PACKS[row.theme]?.label ?? row.theme} theme is already on. Turn it off first.`);
  }

  const snapshot = { version: 1, theme: pack.key, startedAt: new Date().toISOString() };
  const save = () => themeRepo.saveSnapshot(guild.id, snapshot);
  const reason = `${pack.label} theme turned on by ${actor.tag}`;
  const results = [];

  try {
    await themeRepo.saveTheme(guild.id, { theme: pack.key, status: STATUS.APPLYING, snapshot, changedBy: actor.id, changedByTag: actor.tag });
    themeState.set(guild.id, { theme: pack.key, status: STATUS.APPLYING });
    await guild.members.fetchMe().catch(() => {});
    await guild.roles.fetch().catch(() => {});
    await guild.emojis.fetch().catch(() => {});

    const steps = applySteps(guild, pack, snapshot, reason, save, onProgress, hatSettings(pack, row));
    const skippedByMod = new Set(row?.skipped_parts ?? []);
    for (const part of APPLY_ORDER) {
      if (skippedByMod.has(part)) {
        results.push(result(part, 'skipped', SKIPPED_BY_MOD));
        continue;
      }
      onProgress({ part, label: PART_LABELS[part] });
      try {
        const { status, detail } = await steps[part]();
        results.push(result(part, status, detail));
      } catch (err) {
        logger.error(`Theme on: ${part} failed in ${guild.id}:`, { error: err.message });
        results.push(result(part, 'failed', friendlyError(err)));
      }
      await save().catch(err => logger.error('Theme snapshot save failed:', { error: err.message }));
    }

    await themeRepo.saveTheme(guild.id, { theme: pack.key, status: STATUS.ON, snapshot, lastResult: { action: 'on', results } });
    themeState.set(guild.id, { theme: pack.key, status: STATUS.ON });
    logger.info(`${pack.label} theme turned on in ${guild.id} by ${actor.tag}`);
    return { pack, results };
  } catch (err) {
    // Only reached when the database itself fails. Keep what was recorded so it can be undone.
    logger.error(`Theme on aborted in ${guild.id}:`, { error: err.message });
    await themeRepo.setStatus(guild.id, STATUS.ON).catch(() => {});
    themeState.set(guild.id, { theme: pack.key, status: STATUS.ON });
    throw err;
  } finally {
    running.delete(guild.id);
  }
}

function resolveHatStyle(pack, key) {
  return pack.hatStyles[key] ? key : pack.defaultHatStyle;
}

function hatOn(basePng, pack, styleKey, placement = null) {
  const style = pack.hatStyles[resolveHatStyle(pack, styleKey)];
  return addSantaHat(basePng, fs.readFileSync(style.file), placement ?? style.placement);
}

// Is the server's current icon (or banner) one the theme put up? Normally the stored hash
// says so. If a run was cut off between changing the image and saving its hash, the audit
// log can still show the bot made the latest change; then the stored hash is corrected.
// When the audit log can't be read, entry.unverified is set so the result can say why.
async function imageIsOurs(guild, key, entry) {
  const current = key === 'icon' ? guild.icon : guild.banner;
  delete entry.unverified;
  if (current === entry.themedHash) return true;
  if (!current) return false;
  try {
    const logs = await guild.fetchAuditLogs({ type: AuditLogEvent.GuildUpdate, limit: 10 });
    const latest = [...logs.entries.values()].find(e => e.changes?.some(c => c.key === `${key}_hash`));
    const change = latest?.changes.find(c => c.key === `${key}_hash`);
    if (latest && latest.executorId === guild.client.user.id && change?.new === current) {
      entry.themedHash = current;
      return true;
    }
  } catch (err) {
    logger.warn(`Theme: could not read the audit log in ${guild.id}: ${err.message}`);
    entry.unverified = true;
  }
  return false;
}

function notOursDetail(entry, what) {
  return entry.unverified
    ? `the ${what} changed and the bot couldn't check who changed it (it needs View Audit Log), so it was left as it is`
    : 'changed by hand, left as it is';
}

async function applyBotLook(guild, pack, snapshot, reason, hatStyle) {
  const me = guild.members.me;
  const done = [];
  const skipped = [];

  if (botCan(guild, PermissionFlagsBits.ChangeNickname)) {
    const themed = plan.themedNickname(me.nickname ?? me.user.displayName, pack);
    if (themed) {
      snapshot.nick = { original: me.nickname ?? null, themed };
      await me.setNickname(themed, reason);
      done.push('nickname');
    }
  } else {
    skipped.push('nickname (bot lacks Change Nickname)');
  }

  const hadOwn = Boolean(me.avatar);
  if (hadOwn) {
    const original = await download(me.avatarURL({ extension: isAnimated(me.avatar) ? 'gif' : 'png', size: 1024 }));
    await themeRepo.saveBlob(guild.id, 'bot_avatar', isAnimated(me.avatar) ? 'image/gif' : 'image/png', original);
  }
  const base = await download(hadOwn
    ? me.avatarURL({ extension: 'png', forceStatic: true, size: 512 })
    : me.user.displayAvatarURL({ extension: 'png', forceStatic: true, size: 512 }));
  // A still PNG of the look before the hat, so Redo hat can redraw it later
  await themeRepo.saveBlob(guild.id, 'bot_avatar_base', 'image/png', base);
  snapshot.avatar = { hadOwn, themedHash: null };
  const updated = await guild.members.editMe({ avatar: hatOn(base, pack, hatStyle), reason });
  snapshot.avatar.themedHash = updated.avatar ?? null;
  done.push('avatar');

  return { status: skipped.length ? 'partial' : 'done', detail: skipped.length ? `skipped ${skipped.join(', ')}` : 'santa hat avatar and nickname in this server' };
}

async function applyIcon(guild, pack, snapshot, reason, hatStyle, hatPlacement = null) {
  if (!botCan(guild, PermissionFlagsBits.ManageGuild)) return { status: 'skipped', detail: 'bot lacks Manage Server' };
  const hadOwn = Boolean(guild.icon);
  let themed;
  if (hadOwn) {
    const original = await download(guild.iconURL({ extension: isAnimated(guild.icon) ? 'gif' : 'png', size: 1024 }));
    await themeRepo.saveBlob(guild.id, 'icon', isAnimated(guild.icon) ? 'image/gif' : 'image/png', original);
    const base = await download(guild.iconURL({ extension: 'png', forceStatic: true, size: 512 }));
    await themeRepo.saveBlob(guild.id, 'icon_base', 'image/png', base);
    themed = hatOn(base, pack, hatStyle, hatPlacement);
  } else {
    themed = fs.readFileSync(pack.assets.defaultIcon);
  }
  snapshot.icon = { hadOwn, themedHash: null };
  const updated = await guild.setIcon(themed, reason);
  snapshot.icon.themedHash = updated.icon ?? null;
  return { status: 'done', detail: hadOwn ? 'santa hat on the icon' : 'festive icon' };
}

async function applyBanner(guild, pack, snapshot, reason) {
  if (!guild.features.includes('BANNER')) return { status: 'skipped', detail: 'needs boost level 2' };
  if (!botCan(guild, PermissionFlagsBits.ManageGuild)) return { status: 'skipped', detail: 'bot lacks Manage Server' };
  const hadOwn = Boolean(guild.banner);
  let themed;
  if (hadOwn) {
    const original = await download(guild.bannerURL({ extension: isAnimated(guild.banner) ? 'gif' : 'png', size: 1024 }));
    await themeRepo.saveBlob(guild.id, 'banner', isAnimated(guild.banner) ? 'image/gif' : 'image/png', original);
    const base = await download(guild.bannerURL({ extension: 'png', forceStatic: true, size: 1024 }));
    themed = addSnowfall(base);
  } else {
    themed = fs.readFileSync(pack.assets.defaultBanner);
  }
  snapshot.banner = { hadOwn, themedHash: null };
  const updated = await guild.setBanner(themed, reason);
  snapshot.banner.themedHash = updated.banner ?? null;
  return { status: 'done', detail: hadOwn ? 'snowfall over the banner' : 'festive banner' };
}

async function applyRoles(guild, pack, snapshot, reason, save) {
  if (!botCan(guild, PermissionFlagsBits.ManageRoles)) return { status: 'skipped', detail: 'bot lacks Manage Roles' };
  const changes = plan.planRoleChanges(roleInfos(guild), pack, roleFeatures(guild));
  snapshot.roles = [];
  let failed = 0;
  for (const change of changes) {
    try {
      await guild.roles.edit(change.roleId, { ...change.after, reason });
      snapshot.roles.push(change);
      if (snapshot.roles.length % SAVE_EVERY === 0) await save();
    } catch (err) {
      failed++;
      logger.warn(`Theme: could not edit role ${change.roleId}: ${err.message}`);
    }
    await sleep(ROLE_PAUSE_MS);
  }
  const notes = [];
  if (!roleFeatures(guild).roleIcons) notes.push('icons skipped: need boost level 2');
  if (failed) notes.push(`${failed} could not be changed`);
  return {
    status: changes.length === 0 ? 'skipped' : failed ? 'partial' : 'done',
    detail: `${snapshot.roles.length} role${snapshot.roles.length === 1 ? '' : 's'} changed${notes.length ? `; ${notes.join('; ')}` : ''}`,
  };
}

async function applyEmoji(guild, pack, snapshot, reason) {
  if (!botCan(guild, PermissionFlagsBits.CreateGuildExpressions, PermissionFlagsBits.ManageGuildExpressions)) {
    return { status: 'skipped', detail: 'bot lacks Create Expressions' };
  }
  const existing = guild.emojis.cache;
  const used = existing.filter(e => !e.animated && !e.managed).size;
  let free = plan.freeSlots(plan.EMOJI_SLOTS, guild.premiumTier, used);
  const names = new Set(existing.map(e => e.name));
  const wanted = pack.assets.emoji.filter(e => !names.has(e.name));
  snapshot.emojis = [];
  for (const asset of wanted) {
    if (free <= 0) break;
    const emoji = await guild.emojis.create({ attachment: asset.file, name: asset.name, reason });
    snapshot.emojis.push({ id: emoji.id, name: emoji.name });
    free--;
  }
  const added = snapshot.emojis.length;
  if (added === 0) return { status: 'skipped', detail: wanted.length ? 'no free emoji slots' : 'already there' };
  return { status: added < wanted.length ? 'partial' : 'done', detail: `${added} emoji added${added < wanted.length ? ` (${wanted.length - added} left out, no free slots)` : ''}` };
}

async function applySound(guild, pack, snapshot, reason) {
  if (!botCan(guild, PermissionFlagsBits.CreateGuildExpressions, PermissionFlagsBits.ManageGuildExpressions)) {
    return { status: 'skipped', detail: 'bot lacks Create Expressions' };
  }
  const sounds = await guild.soundboardSounds.fetch();
  if (sounds.some(s => s.name === pack.sound.name)) return { status: 'skipped', detail: 'already there' };
  if (plan.freeSlots(plan.SOUNDBOARD_SLOTS, guild.premiumTier, sounds.size) <= 0) return { status: 'skipped', detail: 'no free soundboard slots' };
  const sound = await guild.soundboardSounds.create({
    file: pack.assets.sound,
    contentType: 'audio/ogg',
    name: pack.sound.name,
    emojiName: pack.sound.emojiName,
    volume: pack.sound.volume,
    reason,
  });
  snapshot.sounds = [{ id: sound.soundId, name: sound.name }];
  return { status: 'done', detail: `"${pack.sound.name}" added` };
}

async function applyChannels(guild, pack, snapshot, reason, save, onProgress) {
  if (!botCan(guild, PermissionFlagsBits.ManageChannels)) return { status: 'skipped', detail: 'bot lacks Manage Channels' };
  const targets = themableChannels(guild)
    .map(c => ({ channel: c, kind: CHANNEL_KIND[c.type] }))
    .filter(({ channel, kind }) => channel.manageable && plan.themedChannelName(kind, channel.name, pack));
  snapshot.channels = [];
  let failed = 0;
  for (const [i, { channel, kind }] of targets.entries()) {
    onProgress({ part: 'channels', label: PART_LABELS.channels, done: i, total: targets.length });
    try {
      const original = channel.name;
      const updated = await channel.setName(plan.themedChannelName(kind, original, pack), reason);
      // Store the name Discord actually kept (it normalizes text channel names)
      snapshot.channels.push({ id: channel.id, kind, original, themed: updated.name, renamedAt: Date.now() });
      if (snapshot.channels.length % SAVE_EVERY === 0) await save();
    } catch (err) {
      failed++;
      logger.warn(`Theme: could not rename channel ${channel.id}: ${err.message}`);
    }
    await sleep(CHANNEL_PAUSE_MS);
  }
  const hidden = themableChannels(guild).filter(c => !c.manageable).length;
  const notes = [];
  if (hidden) notes.push(`${hidden} hidden from the bot`);
  if (failed) notes.push(`${failed} could not be renamed`);
  return {
    status: targets.length === 0 ? 'skipped' : failed ? 'partial' : 'done',
    detail: `${snapshot.channels.length} renamed${notes.length ? `; ${notes.join('; ')}` : ''}`,
  };
}

// ---------------------------------------------------------------------------
// Turn off
// ---------------------------------------------------------------------------

// How long the slowest channel must wait for Discord's 2-renames-per-10-minutes limit
function renameWaitMs(snapshot, now = Date.now()) {
  const waits = (snapshot.channels ?? []).map(c => (c.renamedAt ?? 0) + RENAME_WINDOW_MS - now);
  return Math.max(0, ...waits);
}

async function turnOff(guild, { actor, onProgress = () => {} }) {
  const row = await claimAndLoad(guild.id);
  if (!row || row.status === STATUS.OFF) {
    running.delete(guild.id);
    throw new ThemeError('No theme is on right now.');
  }
  const pack = getPack(row.theme);

  const snapshot = row.snapshot ?? {};
  const save = () => themeRepo.saveSnapshot(guild.id, snapshot);
  const reason = `${pack?.label ?? row.theme} theme turned off by ${actor.tag}`;
  const results = [];

  try {
    await themeRepo.saveTheme(guild.id, { theme: row.theme, status: STATUS.REVERTING, snapshot, changedBy: actor.id, changedByTag: actor.tag });
    themeState.set(guild.id, { theme: row.theme, status: STATUS.REVERTING });
    await guild.fetch().catch(() => {});
    await guild.members.fetchMe({ force: true }).catch(() => {});
    await guild.roles.fetch().catch(() => {});
    await guild.channels.fetch().catch(() => {});

    const steps = revertSteps(guild, snapshot, reason, save, onProgress);
    let leftover = false;
    for (const part of [...APPLY_ORDER].reverse()) {
      onProgress({ part, label: PART_LABELS[part] });
      try {
        const r = await steps[part]();
        if (r) {
          results.push(result(part, r.status, r.detail));
          if (r.retry) leftover = true;
        }
      } catch (err) {
        logger.error(`Theme off: ${part} failed in ${guild.id}:`, { error: err.message });
        results.push(result(part, 'failed', friendlyError(err)));
        leftover = true;
      }
      await save().catch(err => logger.error('Theme snapshot save failed:', { error: err.message }));
    }

    // Anything that failed stays in the snapshot and the theme stays ON, so pressing
    // Turn off again retries just those parts.
    const status = leftover ? STATUS.ON : STATUS.OFF;
    await themeRepo.saveTheme(guild.id, { theme: row.theme, status, snapshot: status === STATUS.OFF ? {} : snapshot, lastResult: { action: 'off', results } });
    themeState.set(guild.id, { theme: row.theme, status });
    if (status === STATUS.OFF) {
      for (const key of ['icon', 'icon_base', 'banner', 'bot_avatar', 'bot_avatar_base']) await themeRepo.deleteBlob(guild.id, key).catch(() => {});
    }
    logger.info(`${pack?.label ?? row.theme} theme turned off in ${guild.id} by ${actor.tag}${leftover ? ' (some parts left to retry)' : ''}`);
    return { pack, results, complete: status === STATUS.OFF };
  } catch (err) {
    logger.error(`Theme off aborted in ${guild.id}:`, { error: err.message });
    await themeRepo.setStatus(guild.id, STATUS.ON).catch(() => {});
    themeState.set(guild.id, { theme: row.theme, status: STATUS.ON });
    throw err;
  } finally {
    running.delete(guild.id);
  }
}

// Restores a list in place: handled entries are removed, failed ones stay for a retry
async function restoreList(list, fn, save) {
  let restored = 0, kept = 0, gone = 0, failed = 0;
  for (const item of [...list]) {
    let outcome;
    try {
      outcome = await fn(item);
    } catch (err) {
      logger.warn(`Theme restore failed for ${item.id ?? item.roleId}: ${err.message}`);
      failed++;
      continue;
    }
    if (outcome === 'restored') restored++;
    else if (outcome === 'kept') kept++;
    else gone++;
    list.splice(list.indexOf(item), 1);
    if ((restored + kept + gone) % SAVE_EVERY === 0) await save();
  }
  return { restored, kept, gone, failed };
}

function restoreSummary(noun, { restored, kept, gone, failed }) {
  const bits = [`${restored} ${noun} put back`];
  if (kept) bits.push(`${kept} changed by hand, left as they are`);
  if (gone) bits.push(`${gone} deleted meanwhile`);
  if (failed) bits.push(`${failed} failed, press the same button again to retry`);
  return { status: failed ? 'partial' : 'done', detail: bits.join('; '), retry: failed > 0 };
}

async function revertChannels(guild, snapshot, reason, save, onProgress) {
  if (!snapshot.channels?.length) return null;
  const total = snapshot.channels.length;
  let i = 0;
  const counts = await restoreList(snapshot.channels, async entry => {
    onProgress({ part: 'channels', label: PART_LABELS.channels, done: i++, total });
    const channel = guild.channels.cache.get(entry.id);
    if (!channel) return 'gone';
    if (channel.name !== entry.themed) return 'kept';
    await channel.setName(entry.original, reason);
    await sleep(CHANNEL_PAUSE_MS);
    return 'restored';
  }, save);
  return restoreSummary('channel names', counts);
}

async function revertSound(guild, snapshot, reason) {
  if (!snapshot.sounds?.length) return null;
  const counts = await restoreList(snapshot.sounds, async entry => {
    try {
      await guild.soundboardSounds.delete(entry.id, reason);
      return 'restored';
    } catch (err) {
      if (err.code === 10077) return 'gone'; // Unknown Soundboard Sound
      throw err;
    }
  }, async () => {});
  return counts.failed
    ? { status: 'partial', detail: 'could not remove the sound, press Turn off again to retry', retry: true }
    : { status: 'done', detail: 'removed' };
}

async function revertEmoji(guild, snapshot, reason) {
  if (!snapshot.emojis?.length) return null;
  const counts = await restoreList(snapshot.emojis, async entry => {
    try {
      await guild.emojis.delete(entry.id, reason);
      return 'restored';
    } catch (err) {
      if (err.code === 10014) return 'gone'; // Unknown Emoji
      throw err;
    }
  }, async () => {});
  return {
    status: counts.failed ? 'partial' : 'done',
    detail: `${counts.restored + counts.gone} removed${counts.failed ? `; ${counts.failed} failed, press Turn off again to retry` : ''}`,
    retry: counts.failed > 0,
  };
}

async function revertRoles(guild, snapshot, reason, save) {
  if (!snapshot.roles?.length) return null;
  const features = roleFeatures(guild);
  let flattened = 0;
  const counts = await restoreList(snapshot.roles, async change => {
    const role = guild.roles.cache.get(change.roleId);
    if (!role) return 'gone';
    const restore = plan.planRoleRestore(change, { colors: role.colors, unicodeEmoji: role.unicodeEmoji, icon: role.icon }, features);
    if (!restore.edit) return restore.keptByHand ? 'kept' : 'restored';
    await guild.roles.edit(role.id, { ...restore.edit, reason });
    if (restore.flattened) flattened++;
    await sleep(ROLE_PAUSE_MS);
    return 'restored';
  }, save);
  const summary = restoreSummary('roles', counts);
  if (flattened) {
    summary.detail += `; ${flattened} had a gradient color from when the server had boost level 2, so they got their main color back (gradients need level 2 again)`;
  }
  return summary;
}

async function revertImage(guild, snapshot, key, reason) {
  const entry = snapshot[key];
  if (!entry) return null;
  if (!(await imageIsOurs(guild, key, entry))) {
    const detail = notOursDetail(entry, key);
    delete snapshot[key];
    return { status: entry.unverified ? 'partial' : 'done', detail };
  }
  const blob = entry.hadOwn ? await themeRepo.getBlob(guild.id, key) : null;
  if (entry.hadOwn && !blob) throw new Error(`the saved original ${key} is missing`);
  const original = blob ? Buffer.from(blob.data) : null;
  if (key === 'icon') await guild.setIcon(original, reason);
  else await guild.setBanner(original, reason);
  delete snapshot[key];
  return { status: 'done', detail: entry.hadOwn ? 'original put back' : 'removed (there was none before)' };
}

async function revertBotLook(guild, snapshot, reason) {
  if (!snapshot.nick && !snapshot.avatar) return null;
  const me = guild.members.me;
  const done = [];
  if (snapshot.nick) {
    if (me.nickname === snapshot.nick.themed) {
      await me.setNickname(snapshot.nick.original, reason);
      done.push('nickname put back');
    } else {
      done.push('nickname changed by hand, left as it is');
    }
    delete snapshot.nick;
  }
  if (snapshot.avatar) {
    if (me.avatar === snapshot.avatar.themedHash) {
      const blob = snapshot.avatar.hadOwn ? await themeRepo.getBlob(guild.id, 'bot_avatar') : null;
      if (snapshot.avatar.hadOwn && !blob) throw new Error('the saved original avatar is missing');
      await guild.members.editMe({ avatar: blob ? Buffer.from(blob.data) : null, reason });
      done.push('avatar put back');
    } else {
      done.push('avatar changed by hand, left as it is');
    }
    delete snapshot.avatar;
  }
  return { status: 'done', detail: done.join('; ') };
}

// ---------------------------------------------------------------------------
// One part on its own: a mod can switch a part off (it is put back right away if the
// theme is on, and skipped on every later Turn on) or back on again.
// ---------------------------------------------------------------------------
async function setPartEnabled(guild, part, enabled, { actor, onProgress = () => {} }) {
  if (!TOGGLABLE_PARTS.includes(part)) throw new ThemeError('That part of the theme can\'t be switched on its own.');
  const row = await claimAndLoad(guild.id);
  const label = PART_LABELS[part];
  try {
    const skipped = new Set(row?.skipped_parts ?? []);
    const themeOn = Boolean(row) && row.status !== STATUS.OFF;
    const pack = getPack(row?.theme ?? 'christmas');
    const snapshot = row?.snapshot ?? {};
    const save = () => themeRepo.saveSnapshot(guild.id, snapshot);
    const reason = `${label.replace(/^\S+\s/, '')} ${enabled ? 'switched back on' : 'switched off'} in the ${pack.label} theme by ${actor.tag}`;
    let outcome = { status: 'done', detail: enabled ? 'will be included next time the theme is turned on' : 'will be skipped next time the theme is turned on' };

    if (enabled) {
      skipped.delete(part);
      if (themeOn) {
        if (snapshot[part]?.length) {
          throw new ThemeError(`Some ${label.toLowerCase()} from the last undo were not put back yet. Press undo again first.`);
        }
        await guild.roles.fetch().catch(() => {});
        onProgress({ part, label });
        outcome = await applySteps(guild, pack, snapshot, reason, save, onProgress, hatSettings(pack, row))[part]();
      }
    } else {
      skipped.add(part);
      if (themeOn) {
        await guild.roles.fetch().catch(() => {});
        onProgress({ part, label });
        outcome = (await revertSteps(guild, snapshot, reason, save, onProgress)[part]()) ?? { status: 'done', detail: 'nothing to put back' };
      }
    }

    if (row) await save();
    await themeRepo.setSkippedParts(guild.id, [...skipped], { theme: row?.theme ?? pack.key });
    logger.info(`Theme part ${part} ${enabled ? 'on' : 'off'} in ${guild.id} by ${actor.tag}: ${outcome.detail}`);
    return { pack, part, enabled, themeOn, result: result(part, outcome.status, outcome.detail) };
  } finally {
    running.delete(guild.id);
  }
}

// ---------------------------------------------------------------------------
// Hat style: saves the mod's pick for this server and, while the theme is on, redraws the
// santa hat on the server icon and the bot's server avatar in that style, from the saved
// look before the hat. Anything a mod replaced by hand while the theme was on is left alone.
// ---------------------------------------------------------------------------

// The look before the hat as a still PNG: the base saved at turn-on, or for themes turned
// on before bases were saved, the saved original when it is a PNG
async function beforeHatPng(guildId, baseKey, originalKey) {
  const base = await themeRepo.getBlob(guildId, baseKey);
  if (base) return Buffer.from(base.data);
  const original = await themeRepo.getBlob(guildId, originalKey);
  if (original?.mime === 'image/png') return Buffer.from(original.data);
  return null;
}

// Settings a hat is drawn with: the style's art, and on the server icon a mod's own
// placement if they set one with the adjuster (the bot avatar always uses the style's own)
function hatSettings(pack, row) {
  return { style: resolveHatStyle(pack, row?.hat_style), placement: row?.hat_placement ?? null };
}

async function setHatStyle(guild, styleKey, { actor }) {
  return applyHat(guild, { actor, styleKey, placement: null, iconOnly: false });
}

// The adjuster's Apply: keeps the style, stores the mod's placement, redraws the icon only
async function adjustHat(guild, { actor, placement }) {
  return applyHat(guild, { actor, styleKey: null, placement: plan.clampPlacement(placement), iconOnly: true });
}

async function applyHat(guild, { actor, styleKey, placement, iconOnly }) {
  const row = await claimAndLoad(guild.id);
  try {
    const pack = getPack(row?.theme ?? 'christmas');
    const key = styleKey ?? resolveHatStyle(pack, row?.hat_style);
    if (!pack.hatStyles[key]) throw new ThemeError('Unknown hat style.');
    await themeRepo.setHatStyle(guild.id, key, { theme: pack.key, placement });
    const style = pack.hatStyles[key];
    if (!row || row.status === STATUS.OFF) {
      logger.info(`Theme hat set to ${key} in ${guild.id} by ${actor.tag} (theme off)`);
      return { pack, style, themeOn: false, results: [] };
    }
    const snapshot = row.snapshot ?? {};
    const save = () => themeRepo.saveSnapshot(guild.id, snapshot);
    const reason = `${pack.label} theme hat changed by ${actor.tag}`;
    await guild.fetch().catch(() => {});
    const results = [];

    // Each image is saved the moment it changes, so a failure on the next one can't leave
    // the snapshot pointing at an image that is no longer up (which would block Turn off).
    try {
      const icon = snapshot.icon;
      if (!icon) {
        results.push(result('icon', 'skipped', 'the theme did not change the icon'));
      } else if (!icon.hadOwn) {
        results.push(result('icon', 'skipped', 'it is the festive icon, which has no hat'));
      } else if (!(await imageIsOurs(guild, 'icon', icon))) {
        results.push(result('icon', 'skipped', notOursDetail(icon, 'icon')));
      } else {
        const base = await beforeHatPng(guild.id, 'icon_base', 'icon');
        if (!base) {
          results.push(result('icon', 'skipped', 'the original icon is animated, turn the theme off and on to redraw it'));
        } else {
          const updated = await guild.setIcon(hatOn(base, pack, key, placement), reason);
          icon.themedHash = updated.icon ?? null;
          await save();
          results.push(result('icon', 'done', 'new hat on the server icon'));
        }
      }
    } catch (err) {
      logger.warn(`Theme hat: icon failed in ${guild.id}: ${err.message}`);
      results.push(result('icon', 'failed', friendlyError(err)));
    }

    if (!iconOnly) {
      try {
        const me = await guild.members.fetchMe({ force: true }).catch(() => guild.members.me);
        const avatar = snapshot.avatar;
        if (!avatar) {
          results.push(result('botLook', 'skipped', 'the theme did not change the bot avatar'));
        } else if (me.avatar !== avatar.themedHash) {
          results.push(result('botLook', 'skipped', 'avatar changed by hand, left as it is'));
        } else {
          let base = await beforeHatPng(guild.id, 'bot_avatar_base', 'bot_avatar');
          if (!base && !avatar.hadOwn) base = await download(me.user.displayAvatarURL({ extension: 'png', forceStatic: true, size: 512 }));
          if (!base) {
            results.push(result('botLook', 'skipped', 'the bot\'s original server avatar is animated'));
          } else {
            const updated = await guild.members.editMe({ avatar: hatOn(base, pack, key), reason });
            avatar.themedHash = updated.avatar ?? null;
            await save();
            results.push(result('botLook', 'done', 'new hat on the bot avatar'));
          }
        }
      } catch (err) {
        logger.warn(`Theme hat: bot avatar failed in ${guild.id}: ${err.message}`);
        results.push(result('botLook', 'failed', friendlyError(err)));
      }
    }

    await save();
    logger.info(`Theme hat set to ${key}${placement ? ' (adjusted)' : ''} in ${guild.id} by ${actor.tag}: ${results.map(r => `${r.part}=${r.status}`).join(', ')}`);
    return { pack, style, themeOn: true, results };
  } finally {
    running.delete(guild.id);
  }
}

// Adjuster preview: the server icon as it looked before the hat, with the hat drawn at
// a draft placement. Changes nothing on Discord.
async function hatPreview(guildId, styleKey, placement) {
  const row = await themeRepo.getTheme(guildId);
  const pack = getPack(row?.theme ?? 'christmas');
  const base = await beforeHatPng(guildId, 'icon_base', 'icon');
  if (!base) return null;
  return hatOn(base, pack, styleKey ?? row?.hat_style, placement);
}

// Where the adjuster starts: the saved placement, or the style's own
async function currentHat(guildId) {
  const row = await themeRepo.getTheme(guildId);
  const pack = getPack(row?.theme ?? 'christmas');
  const { style, placement } = hatSettings(pack, row);
  return { pack, styleKey: style, placement: placement ?? pack.hatStyles[style].placement, themeOn: Boolean(row) && row.status !== STATUS.OFF };
}

function isRunning(guildId) {
  return running.has(guildId);
}

module.exports = {
  PACKS,
  PART_LABELS,
  TOGGLABLE_PARTS,
  ThemeError,
  getPack,
  loadAll,
  preview,
  turnOn,
  turnOff,
  setPartEnabled,
  setHatStyle,
  adjustHat,
  hatPreview,
  currentHat,
  renameWaitMs,
  isRunning,
};
