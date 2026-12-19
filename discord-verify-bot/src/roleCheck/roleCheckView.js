// ============================================================
// ROLE CHECK — embeds and components
// customId scheme: verif:rc:<action>:<sessionId>   (weekly post button: verif:rc:weekly:<guildId>)
// ============================================================

const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  StringSelectMenuBuilder,
  StringSelectMenuOptionBuilder,
} = require('discord.js');
const { rolesToRestore, visibleInMode } = require('./roleCheckScan');
const { DAYS, hourLabel, describeSchedule } = require('./roleCheckSchedule');

const PAGE_SIZE = 10;
const COLOR = 0x5865F2;

const KIND_LABEL = {
  CORE:       '🔴 Verified role missing',
  SELF:       '🟡 Only self-roles missing',
  UNVERIFIED: '⚪ Lost @Unverified',
  NO_SAVED:   '⚫ No saved role — can\'t restore',
};
const DAY_CHOICES  = [['7', 'Last 1 week'], ['14', 'Last 2 weeks'], ['30', 'Last 1 month'], ['0', 'All time']];
const MODE_CHOICES = [['all', 'All saved roles', 'Verified role, base role and saved self-roles'], ['core', 'Verified role only', 'Initiate / Traveler / NSFW Only and the base role']];

function clip(text, max) {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function roleList(ids, guild, max = 300) {
  if (!ids.length) return '';
  return clip(ids.map(id => guild.roles.cache.get(id)?.name ?? id).join(', '), max);
}

function daysLabel(days) {
  return DAY_CHOICES.find(([v]) => Number(v) === days)?.[1] ?? `Last ${days} days`;
}

function modeLabel(mode) {
  return MODE_CHOICES.find(([v]) => v === mode)[1];
}

function selectRow(customId, placeholder, options, { min = 1, max = 1 } = {}) {
  return new ActionRowBuilder().addComponents(
    new StringSelectMenuBuilder().setCustomId(customId).setPlaceholder(placeholder)
      .setMinValues(min).setMaxValues(max).addOptions(options),
  );
}

function button(customId, label, style = ButtonStyle.Secondary, disabled = false) {
  return new ButtonBuilder().setCustomId(customId).setLabel(label).setStyle(style).setDisabled(disabled);
}

function visibleFindings(session) {
  return (session.scan?.findings ?? []).filter(f => visibleInMode(f, session.mode));
}

function pageCount(total) {
  return Math.max(1, Math.ceil(total / PAGE_SIZE));
}

// ---------------------------------------------------------------- launcher

function buildLauncher(session, schedule) {
  const embed = new EmbedBuilder()
    .setColor(COLOR)
    .setTitle('🩹 Role Check')
    .setDescription([
      'Finds members whose roles don\'t match what the bot gave them:',
      `${KIND_LABEL.CORE} — e.g. another bot wiped them right after a rejoin`,
      `${KIND_LABEL.SELF} — the member may have changed these on purpose`,
      `${KIND_LABEL.UNVERIFIED} — not verified yet, but has no @Unverified`,
      `${KIND_LABEL.NO_SAVED}`,
      '',
      `**Time frame:** ${daysLabel(session.days)} (by latest join or verification)`,
      `**Restore:** ${modeLabel(session.mode)}`,
      `**Weekly report:** ${describeSchedule(schedule)}`,
      '',
      'Nothing changes until you press a restore button on the results.',
    ].join('\n'));

  return {
    embeds: [embed],
    components: [
      selectRow(`verif:rc:days:${session.id}`, 'Time frame…', DAY_CHOICES.map(([v, label]) =>
        new StringSelectMenuOptionBuilder().setValue(v).setLabel(label).setDefault(Number(v) === session.days))),
      selectRow(`verif:rc:mode:${session.id}`, 'What to restore…', MODE_CHOICES.map(([v, label, desc]) =>
        new StringSelectMenuOptionBuilder().setValue(v).setLabel(label).setDescription(desc).setDefault(v === session.mode))),
      new ActionRowBuilder().addComponents(
        button(`verif:rc:scan:${session.id}`, '🔍 Run check', ButtonStyle.Primary),
        button(`verif:rc:ignored:${session.id}`, '🙈 Ignored members'),
        button(`verif:rc:weeklycfg:${session.id}`, '📅 Weekly report'),
      ),
    ],
  };
}

// ---------------------------------------------------------------- results

function findingLine(n, f, mode, guild) {
  const restore = rolesToRestore(f, mode);
  const parts = [`**${n}.** <@${f.userId}> (${clip(f.tag ?? f.userId, 40)}) — ${KIND_LABEL[f.kind]}`];
  if (restore.length) parts.push(`  ↳ will add: ${roleList(restore, guild)}`);
  if (mode === 'core' && f.self.length) parts.push(`  ↳ self-roles also missing (not restored in this mode): ${roleList(f.self, guild, 150)}`);
  if (f.blocked.length) parts.push(`  ↳ ⚠️ above the bot's role, add by hand: ${roleList(f.blocked, guild, 150)}`);
  if (f.deleted.length) parts.push(`  ↳ ${f.deleted.length} saved role(s) no longer exist in the server`);
  return parts.join('\n');
}

// A coloured box shown above the list right after an action, so the mod sees what happened
function noticeEmbed(notice) {
  return new EmbedBuilder()
    .setColor(notice.ok === false ? 0xED4245 : 0x57F287)
    .setTitle(notice.title)
    .setDescription(notice.text || null);
}

// Shown while a check or a restore runs: buttons are hidden so nothing is pressed twice
function buildWorking(title, text) {
  return {
    content: '',
    embeds: [new EmbedBuilder().setColor(0x5865F2).setTitle(title).setDescription(text || null)],
    components: [],
  };
}

function buildError(session, text) {
  return {
    content: '',
    embeds: [new EmbedBuilder().setColor(0xED4245).setTitle('❌ That didn\'t work').setDescription(text)],
    components: [new ActionRowBuilder().addComponents(
      button(`verif:rc:scan:${session.id}`, '🔄 Try again', ButtonStyle.Primary),
      button(`verif:rc:home:${session.id}`, '↩ Back'),
    )],
  };
}

function buildResults(session, guild, notice = null) {
  const all   = visibleFindings(session);
  const pages = pageCount(all.length);
  session.page = Math.min(session.page, pages - 1);
  const start = session.page * PAGE_SIZE;
  const pageItems = all.slice(start, start + PAGE_SIZE);
  const restorable = all.filter(f => rolesToRestore(f, session.mode).length);
  const selectedRestorable = restorable.filter(f => session.selected.has(f.userId));
  const scan = session.scan;

  const counts = Object.keys(KIND_LABEL)
    .map(k => [k, all.filter(f => f.kind === k).length])
    .filter(([, c]) => c > 0)
    .map(([k, c]) => `${KIND_LABEL[k].split(' ')[0]} ${c}`)
    .join('  ');

  const embed = new EmbedBuilder()
    .setColor(all.length ? 0xFEE75C : 0x57F287)
    .setTitle(`🩹 Role Check — ${all.length} member${all.length === 1 ? '' : 's'} found`)
    .setDescription(all.length
      ? pageItems.map((f, i) => findingLine(start + i + 1, f, session.mode, guild)).join('\n\n')
      : '✅ Everyone checked has the roles the bot gave them.')
    .addFields(
      { name: 'Found', value: counts || 'none', inline: true },
      { name: 'Checked', value: `${scan.checked} in server · ${scan.left} left · ${scan.ignored} ignored`, inline: true },
      { name: 'Settings', value: `${daysLabel(session.days)} · ${modeLabel(session.mode)}`, inline: false },
    )
    .setFooter({ text: `Page ${session.page + 1}/${pages} · pick members below, then restore or ignore · 🔄 rescans` });

  const rows = [];
  if (pageItems.length) {
    rows.push(selectRow(`verif:rc:sel:${session.id}`, 'Pick members on this page…', pageItems.map((f, i) =>
      new StringSelectMenuOptionBuilder()
        .setValue(f.userId)
        .setLabel(clip(`${start + i + 1}. ${f.tag ?? f.userId}`, 100))
        .setDescription(clip(KIND_LABEL[f.kind].replace(/^\S+\s/, ''), 100))
        .setDefault(session.selected.has(f.userId))), { min: 0, max: pageItems.length }));
  }
  const onlyOne = session.selected.size === 1
    && restorable.some(f => f.userId === [...session.selected][0]);
  rows.push(new ActionRowBuilder().addComponents(
    button(`verif:rc:restoresel:${session.id}`, `✅ Restore selected (${selectedRestorable.length})`, ButtonStyle.Success, !selectedRestorable.length),
    button(`verif:rc:restoreall:${session.id}`, `Restore all (${restorable.length})`, ButtonStyle.Primary, !restorable.length),
    button(`verif:rc:pick:${session.id}`, '✏️ Choose roles', ButtonStyle.Secondary, !onlyOne),
    button(`verif:rc:ignore:${session.id}`, `🙈 Ignore selected (${session.selected.size})`, ButtonStyle.Danger, !session.selected.size),
  ));
  rows.push(new ActionRowBuilder().addComponents(
    button(`verif:rc:prev:${session.id}`, '◀', ButtonStyle.Secondary, session.page === 0),
    button(`verif:rc:next:${session.id}`, '▶', ButtonStyle.Secondary, session.page >= pages - 1),
    button(`verif:rc:togglemode:${session.id}`, session.mode === 'all' ? 'Switch to: verified role only' : 'Switch to: all saved roles'),
    button(`verif:rc:scan:${session.id}`, '🔄 Rescan'),
    button(`verif:rc:home:${session.id}`, '↩ Back'),
  ));
  return { content: '', embeds: notice ? [noticeEmbed(notice), embed] : [embed], components: rows };
}

// ---------------------------------------------------------------- choose roles for one member

function buildPick(session, finding, guild) {
  const roles = rolesToRestore(finding, session.mode);
  const embed = new EmbedBuilder()
    .setColor(COLOR)
    .setTitle('✏️ Choose roles to give back')
    .setDescription(`<@${finding.userId}> (${finding.tag ?? finding.userId})\nUntick any role you don't want to give back, then press **Restore these**.`);
  return {
    embeds: [embed],
    components: [
      selectRow(`verif:rc:pickroles:${session.id}`, 'Roles to give back…', roles.slice(0, 25).map(id =>
        new StringSelectMenuOptionBuilder().setValue(id).setLabel(clip(guild.roles.cache.get(id)?.name ?? id, 100))
          .setDefault((session.pickRoles ?? roles).includes(id))), { min: 0, max: Math.min(roles.length, 25) }),
      new ActionRowBuilder().addComponents(
        button(`verif:rc:pickdo:${session.id}`, '✅ Restore these', ButtonStyle.Success, !(session.pickRoles ?? roles).length),
        button(`verif:rc:results:${session.id}`, '↩ Back to list'),
      ),
    ],
  };
}

// ---------------------------------------------------------------- confirm restore-all

function buildConfirmAll(session, count) {
  return {
    embeds: [new EmbedBuilder().setColor(0xFEE75C).setTitle('Restore roles for everyone in the list?')
      .setDescription(`This gives back roles to **${count}** member${count === 1 ? '' : 's'} (${modeLabel(session.mode).toLowerCase()}). Each member is re-checked right before, and nothing is removed from anyone.`)],
    components: [new ActionRowBuilder().addComponents(
      button(`verif:rc:restoreallyes:${session.id}`, `Yes, restore ${count}`, ButtonStyle.Success),
      button(`verif:rc:results:${session.id}`, 'Cancel'),
    )],
  };
}

function buildRestoreSummary(result) {
  const n = result.restored.length;
  const lines = [];
  if (n) lines.push(`Gave back ${result.rolesAdded} role${result.rolesAdded === 1 ? '' : 's'} to ${clip(result.restored.map(id => `<@${id}>`).join(', '), 1500)}.`);
  if (result.nothing.length) lines.push(`➖ ${result.nothing.length} already had their roles back — nothing added.`);
  if (result.left.length)    lines.push(`🚪 ${result.left.length} left the server — skipped.`);
  if (result.failed.length)  lines.push(`❌ ${result.failed.length} failed: ${clip(result.failed.map(f => `<@${f.userId}> (${f.error})`).join(', '), 800)}`);
  return {
    ok: result.failed.length === 0,
    title: result.failed.length && !n
      ? '❌ Restore failed'
      : `✅ Restore finished — ${n} member${n === 1 ? '' : 's'} fixed`,
    text: lines.join('\n'),
  };
}

// ---------------------------------------------------------------- ignored list

function buildIgnored(session, notice = null) {
  const all   = session.ignored;
  const pages = pageCount(all.length);
  session.ignoredPage = Math.min(session.ignoredPage, pages - 1);
  const start = session.ignoredPage * PAGE_SIZE;
  const items = all.slice(start, start + PAGE_SIZE);

  const line = (r, n) => {
    const by = r.ignored_by_tag ?? (r.ignored_by ? `<@${r.ignored_by}>` : 'a mod');
    const rejoined = r.last_joined_at && new Date(r.last_joined_at) > new Date(r.ignored_at) ? ' · rejoined since, so checked again' : '';
    return `**${n}.** <@${r.discord_user_id}> — by ${by} <t:${Math.floor(new Date(r.ignored_at).getTime() / 1000)}:R>${rejoined}`;
  };

  const embed = new EmbedBuilder()
    .setColor(COLOR)
    .setTitle(`🙈 Ignored members — ${all.length}`)
    .setDescription(all.length
      ? items.map((r, i) => line(r, start + i + 1)).join('\n')
      : 'Nobody is ignored. Members you ignore in the results show up here.')
    .setFooter({ text: `Page ${session.ignoredPage + 1}/${pages} · ignored members are left out of checks and weekly reports until they rejoin or you un-ignore them` });

  const rows = [];
  if (items.length) {
    rows.push(selectRow(`verif:rc:igsel:${session.id}`, 'Pick members on this page…', items.map((r, i) =>
      new StringSelectMenuOptionBuilder().setValue(r.discord_user_id).setLabel(clip(`${start + i + 1}. ${r.discord_user_id}`, 100))
        .setDefault(session.ignoredSelected.has(r.discord_user_id))), { min: 0, max: items.length }));
  }
  rows.push(new ActionRowBuilder().addComponents(
    button(`verif:rc:unignore:${session.id}`, `↩ Un-ignore selected (${session.ignoredSelected.size})`, ButtonStyle.Primary, !session.ignoredSelected.size),
    button(`verif:rc:igprev:${session.id}`, '◀', ButtonStyle.Secondary, session.ignoredPage === 0),
    button(`verif:rc:ignext:${session.id}`, '▶', ButtonStyle.Secondary, session.ignoredPage >= pages - 1),
    button(`verif:rc:home:${session.id}`, '↩ Back'),
  ));
  return { content: '', embeds: notice ? [noticeEmbed(notice), embed] : [embed], components: rows };
}

// ---------------------------------------------------------------- weekly report settings

function buildWeeklySettings(session, schedule) {
  const embed = new EmbedBuilder()
    .setColor(COLOR)
    .setTitle('📅 Weekly role check report')
    .setDescription([
      `**Now:** ${describeSchedule(schedule)}`,
      '',
      'Each week the bot checks the last 1 week and posts a short report in the mod panel channel, with a button to open the full list.',
      'Mods then restore, pick, or ignore members as usual. The report itself never changes anyone\'s roles.',
    ].join('\n'));

  return {
    content: '',
    embeds: [embed],
    components: [
      selectRow(`verif:rc:wday:${session.id}`, 'Day…', [
        new StringSelectMenuOptionBuilder().setValue('-1').setLabel('Off — no weekly report').setDefault(!schedule.enabled),
        ...DAYS.map((d, i) => new StringSelectMenuOptionBuilder().setValue(String(i)).setLabel(d).setDefault(schedule.enabled && schedule.day === i)),
      ]),
      selectRow(`verif:rc:whour:${session.id}`, 'Time (IST)…', Array.from({ length: 24 }, (_, h) =>
        new StringSelectMenuOptionBuilder().setValue(String(h)).setLabel(`${hourLabel(h)} IST`).setDefault(schedule.hour === h))),
      new ActionRowBuilder().addComponents(button(`verif:rc:home:${session.id}`, '↩ Back')),
    ],
  };
}

// ---------------------------------------------------------------- weekly post in the channel

function buildWeeklyPost(guildId, scan, schedule) {
  const by = kind => scan.findings.filter(f => f.kind === kind).length;
  const total = scan.findings.length;
  const embed = new EmbedBuilder()
    .setColor(total ? 0xFEE75C : 0x57F287)
    .setTitle('🩹 Weekly role check')
    .setDescription(total
      ? [
          `**${total}** member${total === 1 ? '' : 's'} from the last week don't have the roles the bot gave them:`,
          `${KIND_LABEL.CORE}: **${by('CORE')}**`,
          `${KIND_LABEL.UNVERIFIED}: **${by('UNVERIFIED')}**`,
          `${KIND_LABEL.SELF}: **${by('SELF')}**`,
          `${KIND_LABEL.NO_SAVED}: **${by('NO_SAVED')}**`,
          '',
          'Press **Open report** to see who, then restore, pick or ignore. Nothing has been changed.',
        ].join('\n')
      : '✅ Everyone who joined or was verified in the last week has the roles the bot gave them.')
    .setFooter({ text: `${scan.checked} checked · ${scan.ignored} ignored · next report ${describeSchedule(schedule)}` });

  return {
    embeds: [embed],
    components: total ? [new ActionRowBuilder().addComponents(
      button(`verif:rc:weekly:${guildId}`, '📋 Open report', ButtonStyle.Primary),
    )] : [],
  };
}

module.exports = {
  PAGE_SIZE,
  visibleFindings,
  buildLauncher,
  buildResults,
  buildWorking,
  buildError,
  buildPick,
  buildConfirmAll,
  buildRestoreSummary,
  buildIgnored,
  buildWeeklySettings,
  buildWeeklyPost,
};
