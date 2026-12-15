const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  ModalBuilder,
  StringSelectMenuBuilder,
  StringSelectMenuOptionBuilder,
  TextInputBuilder,
  TextInputStyle,
} = require('discord.js');
const { PAGE_SIZE, SCAN_CAP } = require('../db/reviewLogRepository');
const { clip, addSubmissionFields } = require('../utils/embeds');
const { getPreset } = require('../utils/rejectionPresets');

const COLORS = { RED: 0xED4245, GREEN: 0x57F287, BLURPLE: 0x5865F2, YELLOW: 0xFEE75C };

const STATUS_LABELS = {
  PENDING:         '⏳ In progress',
  AWAITING_MOD:    '🕐 Awaiting review',
  VERIFIED:        '✅ Verified',
  REJECTED:        '❌ Rejected',
  TIMED_OUT:       '⌛ Timed out',
  LEFT_UNVERIFIED: '🚪 Left unverified',
};
const STATUS_COLORS = { VERIFIED: COLORS.GREEN, REJECTED: COLORS.RED, AWAITING_MOD: COLORS.YELLOW };

const REJECTED_VIEW_STATUSES = ['REJECTED', 'AWAITING_MOD', 'VERIFIED', 'LEFT_UNVERIFIED'];
const CONTENT_LABELS       = { SFW: '🌞 SFW only', NSFW: '🌗 SFW + NSFW', NSFW_ONLY: '🔞 NSFW only' };
const ROLE_ASSIGNED_LABELS = { TRAVELER: 'Traveler', INITIATE: 'Initiate', NSFW_ONLY: 'NSFW only' };
const PERIOD_LABELS        = { all: 'All time', 1: 'Last 24 hours', 7: 'Last 7 days', 30: 'Last 30 days', 90: 'Last 90 days' };

const VIEW_META = {
  rejected: { title: '❌ Rejected Members',  color: COLORS.RED },
  verified: { title: '✅ Verified Members',  color: COLORS.GREEN },
  any:      { title: '👥 Members',           color: COLORS.BLURPLE },
};

const unix = (date) => Math.floor(date.getTime() / 1000);
const isoDay = (date) => date.toISOString().slice(0, 10);
const lastName = (row) => row.displayName ?? row.usernames?.at(-1) ?? null;

function describeFilters(f) {
  const parts = [];
  if (f.userId)        parts.push(`member <@${f.userId}>`);
  if (f.name)          parts.push(`name “${clip(f.name, 30)}”`);
  if (f.modId)         parts.push(`mod <@${f.modId}>`);
  if (f.reason)        parts.push(`reason “${clip(f.reason, 30)}”`);
  if (f.reasonCode)    parts.push(`preset ${getPreset(f.reasonCode)?.label ?? f.reasonCode}`);
  if (f.period !== 'all' && f.period !== 'custom') parts.push(PERIOD_LABELS[f.period].toLowerCase());
  if (f.from || f.to) {
    const from = f.from ? isoDay(f.from) : '…';
    const to   = f.to ? isoDay(new Date(f.to.getTime() - 86400000)) : '…';
    parts.push(`${from} → ${to}`);
  }
  if (f.minRejections) parts.push(`≥ ${f.minRejections} rejections`);
  if (f.status)        parts.push(STATUS_LABELS[f.status] ?? f.status);
  if (f.content)       parts.push(CONTENT_LABELS[f.content] ?? f.content);
  if (f.roleId)        parts.push(`role <@&${f.roleId}>`);
  return parts.length > 0 ? parts.join(' · ') : '_none_';
}

function formatRow(view, row, n) {
  const name    = lastName(row);
  const nameTxt = name ? ` · \`${clip(name, 30)}\`` : '';

  if (view === 'rejected') {
    const matched = row.matchedCount !== row.total ? ` (${row.matchedCount} match)` : '';
    const status  = STATUS_LABELS[row.status] ?? 'unknown';
    const mod     = row.rejectedBy ? ` by <@${row.rejectedBy}>` : '';
    return `**${n}.** <@${row.userId}>${nameTxt} · **${row.total}×**${matched} · ${status}\n ↳ <t:${unix(row.rejectedAt)}:R>${mod} — ${clip(row.reason, 80)}`;
  }

  if (view === 'verified') {
    const role     = ROLE_ASSIGNED_LABELS[row.roleAssigned] ?? '—';
    const when     = row.verifiedAt ? ` · <t:${unix(row.verifiedAt)}:R>` : '';
    const approver = row.approvedBy ? `approved by <@${row.approvedBy}>`
      : row.approvedByTag ? `approved by ${row.approvedByTag}`
      : 'approver unknown (auto / legacy)';
    const prior    = row.rejectionCount > 0 ? ` · ↩️ rejected ${row.rejectionCount}× before` : '';
    return `**${n}.** <@${row.userId}>${nameTxt} · ${role}${when}\n ↳ ${approver}${prior}`;
  }

  const joined = row.joinedAt ? ` · joined <t:${unix(row.joinedAt)}:R>` : '';
  const prior  = row.rejectionCount > 0 ? ` · ❌ ${row.rejectionCount}×` : '';
  return `**${n}.** <@${row.userId}>${nameTxt} · ${STATUS_LABELS[row.status] ?? row.status}${joined}${prior}`;
}

function buildListEmbed(view, result, filters) {
  const meta  = VIEW_META[view];
  const pages = Math.max(1, Math.ceil(result.total / PAGE_SIZE));
  const body  = result.rows.length > 0
    ? result.rows.map((row, i) => formatRow(view, row, result.page * PAGE_SIZE + i + 1)).join('\n')
    : '_No members match these filters._';
  const warning = result.truncated
    ? `⚠️ Name / content / role filters only searched the newest ${SCAN_CAP} records — narrow the filters for a complete result.\n\n`
    : '';

  return new EmbedBuilder()
    .setColor(meta.color)
    .setTitle(`${meta.title} — ${result.total} found`)
    .setDescription(clip(`**Filters:** ${describeFilters(filters)}\n\n${warning}${body}`, 4096))
    .setFooter({ text: `Page ${result.page + 1}/${pages} · dates in UTC · pick a member below to open their file` });
}

function pickOption(view, row) {
  const label = clip(lastName(row) ?? row.userId, 100);
  let description;
  if (view === 'rejected') {
    description = `${row.total}× rejected · ${row.reason}`;
  } else if (view === 'verified') {
    description = `${ROLE_ASSIGNED_LABELS[row.roleAssigned] ?? 'Verified'}${row.rejectionCount > 0 ? ` · ${row.rejectionCount}× rejected before` : ''}`;
  } else {
    description = `${STATUS_LABELS[row.status] ?? row.status}${row.rejectionCount > 0 ? ` · ${row.rejectionCount}× rejected` : ''}`;
  }
  return new StringSelectMenuOptionBuilder()
    .setValue(row.userId)
    .setLabel(label)
    .setDescription(clip(description, 100) || '—');
}

function selectRow(customId, placeholder, options) {
  return new ActionRowBuilder().addComponents(
    new StringSelectMenuBuilder().setCustomId(customId).setPlaceholder(placeholder).addOptions(options),
  );
}

// Clip the name, not the count: "(12)" is the part mods use to pick a moderator
function modOptionLabel(m) {
  const suffix = m.count > 0 ? ` (${m.count})` : '';
  return clip(m.label, 100 - suffix.length) + suffix;
}

function option(value, label, selected) {
  return new StringSelectMenuOptionBuilder().setValue(String(value)).setLabel(label).setDefault(Boolean(selected));
}

/**
 * Components under a result page. At most 5 rows: pick, period, status|content, mod, buttons.
 * modOptions: [{ id, label, count }] resolved by the caller.
 */
function buildListComponents(sid, view, result, filters, modOptions = []) {
  const rows = [];
  const pages = Math.max(1, Math.ceil(result.total / PAGE_SIZE));

  if (result.rows.length > 0) {
    rows.push(selectRow(`verif:rl:pick:${sid}`, 'Open a member’s file…', result.rows.map(r => pickOption(view, r))));
  }

  rows.push(selectRow(
    `verif:rl:period:${sid}`,
    filters.period === 'custom' ? 'Custom date range (pick to replace)' : 'Date range…',
    Object.entries(PERIOD_LABELS).map(([value, label]) => option(value, label, filters.period === value)),
  ));

  if (view === 'verified') {
    rows.push(selectRow(
      `verif:rl:content:${sid}`, 'Content preference…',
      [option('any', 'Any content preference', !filters.content),
       ...Object.entries(CONTENT_LABELS).map(([value, label]) => option(value, label, filters.content === value))],
    ));
  } else {
    const statuses = view === 'rejected' ? REJECTED_VIEW_STATUSES : Object.keys(STATUS_LABELS);
    rows.push(selectRow(
      `verif:rl:status:${sid}`, 'Current status…',
      [option('any', 'Any status', !filters.status),
       ...statuses.map(s => option(s, STATUS_LABELS[s], filters.status === s))],
    ));
  }

  if (view !== 'any' && (modOptions.length > 0 || filters.modId)) {
    const mods = [...modOptions];
    if (filters.modId && !mods.some(m => m.id === filters.modId)) {
      mods.unshift({ id: filters.modId, label: filters.modId, count: 0 });
    }
    rows.push(selectRow(
      `verif:rl:mod:${sid}`,
      view === 'rejected' ? 'Rejected by…' : 'Approved by…',
      [option('any', 'Any moderator', !filters.modId),
       ...mods.slice(0, 24).map(m => option(m.id, modOptionLabel(m), filters.modId === m.id))],
    ));
  }

  rows.push(new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`verif:rl:prev:${sid}`).setLabel('◀ Prev')
      .setStyle(ButtonStyle.Secondary).setDisabled(result.page <= 0),
    new ButtonBuilder().setCustomId(`verif:rl:next:${sid}`).setLabel('Next ▶')
      .setStyle(ButtonStyle.Secondary).setDisabled(result.page + 1 >= pages),
    new ButtonBuilder().setCustomId(`verif:rl:filters:${sid}`).setLabel('🎛️ More Filters')
      .setStyle(ButtonStyle.Primary),
    new ButtonBuilder().setCustomId(`verif:rl:reset:${sid}`).setLabel('🧹 Reset')
      .setStyle(ButtonStyle.Secondary),
  ));

  return rows;
}

// ---------------------------------------------------------------- panel launcher

function buildLauncherEmbed() {
  return new EmbedBuilder()
    .setColor(COLORS.BLURPLE)
    .setTitle('🔎 Search Members')
    .setDescription(
      'Search the verification logs and open any member’s full file — rejections, approval, activity.\n\n' +
      '• **Pick a log** below to search by name, username or user ID.\n' +
      '• Or jump straight to the **latest** rejections / verifications.\n\n' +
      'Every result page lets you filter by date, status, mod, rejection count and more.\n' +
      'Slash commands: `/member` and `/review-log` (adds member, mod, role and content filters).'
    );
}

function buildLauncherComponents(guildId) {
  return [
    selectRow(`verif:rl:launch:${guildId}`, 'Search in…', [
      new StringSelectMenuOptionBuilder().setValue('rejected').setLabel('Rejected log').setDescription('Reasons, repeat rejections, who rejected').setEmoji('❌'),
      new StringSelectMenuOptionBuilder().setValue('verified').setLabel('Verified log').setDescription('Who approved, role assigned, prior rejections').setEmoji('✅'),
      new StringSelectMenuOptionBuilder().setValue('any').setLabel('Any member').setDescription('Every status, by name or ID').setEmoji('👥'),
    ]),
    new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`verif:rl:latest:rejected:${guildId}`).setLabel('📕 Latest rejections').setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId(`verif:rl:latest:verified:${guildId}`).setLabel('✅ Latest verified').setStyle(ButtonStyle.Secondary),
    ),
  ];
}

// ---------------------------------------------------------------- modals

function textInput(id, label, { placeholder, value, maxLength = 100 } = {}) {
  const input = new TextInputBuilder()
    .setCustomId(id)
    .setLabel(label)
    .setStyle(TextInputStyle.Short)
    .setMaxLength(maxLength)
    .setRequired(false);
  if (placeholder) input.setPlaceholder(placeholder);
  if (value) input.setValue(String(value));
  return new ActionRowBuilder().addComponents(input);
}

function buildStartModal(view, guildId) {
  const modal = new ModalBuilder()
    .setCustomId(`verif:rl:start:${view}:${guildId}`)
    .setTitle(`Search — ${VIEW_META[view].title.replace(/^\S+\s/, '')}`);
  modal.addComponents(textInput('name', 'Name, username or user ID', { placeholder: 'Leave blank to list everyone' }));
  if (view === 'rejected') {
    modal.addComponents(textInput('reason', 'Reason contains', { placeholder: 'e.g. age, too short, spam' }));
  }
  return modal;
}

function buildFiltersModal(sid, view, f) {
  const modal = new ModalBuilder().setCustomId(`verif:rl:filtersubmit:${sid}`).setTitle('More Filters');
  modal.addComponents(textInput('name', 'Name, username or user ID', { value: f.name ?? f.userId }));
  if (view === 'rejected') {
    modal.addComponents(textInput('reason', 'Reason contains', { value: f.reason }));
  }
  modal.addComponents(
    textInput('from', 'From date (YYYY-MM-DD, UTC)', { placeholder: '2026-12-01', value: f.from ? isoDay(f.from) : '', maxLength: 10 }),
    textInput('to', 'To date (YYYY-MM-DD, UTC)', { placeholder: '2026-12-31', value: f.to ? isoDay(new Date(f.to.getTime() - 86400000)) : '', maxLength: 10 }),
    textInput('min', 'Min rejections (e.g. 2)', { value: f.minRejections, maxLength: 2 }),
  );
  return modal;
}

// ---------------------------------------------------------------- member dossier

function buildDossierEmbed({ userId, member, rejections, events, state, user, inGuild }) {
  const usernames = member?.username_history ?? [];
  const status    = member?.verification_status;
  const approval  = events.find(e => e.type === 'VERIFIED');

  const embed = new EmbedBuilder()
    .setColor(STATUS_COLORS[status] ?? COLORS.BLURPLE)
    .setTitle(`🪪 ${clip(user?.tag ?? usernames.at(-1) ?? userId, 100)}`)
    .setDescription(`<@${userId}> · \`${userId}\``)
    .setTimestamp();

  if (user) embed.setThumbnail(user.displayAvatarURL({ dynamic: true }));

  const presence = inGuild === null ? '' : inGuild ? '\n🟢 In server now' : '\n⚪ Not in server';
  embed.addFields({ name: '📌 Status', value: `${STATUS_LABELS[status] ?? '❔ No record'}${presence}`, inline: true });

  if (member) {
    const joined = [];
    if (member.first_joined_at) joined.push(`First: <t:${unix(new Date(member.first_joined_at))}:D>`);
    if (member.last_joined_at && member.rejoin_count > 0) joined.push(`Last: <t:${unix(new Date(member.last_joined_at))}:R>`);
    if (member.last_left_at) joined.push(`Left: <t:${unix(new Date(member.last_left_at))}:R>`);
    if (member.rejoin_count > 0) joined.push(`Rejoins: ${member.rejoin_count}`);
    if (joined.length > 0) embed.addFields({ name: '📅 Joined', value: joined.join('\n'), inline: true });
  }
  if (user) {
    embed.addFields({ name: '🎂 Account', value: `<t:${unix(new Date(user.createdTimestamp))}:D>`, inline: true });
  }
  if (usernames.length > 0) {
    embed.addFields({ name: '🏷️ Names Seen', value: clip(usernames.slice(-6).map(u => `\`${u}\``).join(', '), 1024) });
  }

  if (status === 'VERIFIED') {
    const by = approval?.triggeredBy ? ` · by <@${approval.triggeredBy}>` : '';
    const when = member.verified_at ? ` · <t:${unix(new Date(member.verified_at))}:R>` : '';
    embed.addFields({
      name: '✅ Verification',
      value: `${ROLE_ASSIGNED_LABELS[member.role_assigned] ?? '—'} · ${CONTENT_LABELS[member.content_preference] ?? '—'}${when}${by}`,
    });
  } else if (state) {
    embed.addFields({ name: '⏳ Verification', value: `In progress — step **${state.step}**` });
  }

  if (rejections.length > 0) {
    const last = rejections.at(-1);
    const by = last.rejectedBy ? ` by <@${last.rejectedBy}>` : '';
    embed.addFields({
      name: `❌ Rejections (${rejections.length}×)`,
      value: `Last: **#${last.rejectionNo}** <t:${unix(last.rejectedAt)}:R>${by}\n**Reason:** ${clip(last.reason, 300)}`,
    });
  } else {
    embed.addFields({ name: '❌ Rejections', value: '_None_' });
  }

  if (member?.notes) embed.addFields({ name: '🗒️ Notes', value: clip(member.notes, 1024) });

  if (events.length > 0) {
    const lines = events.slice(0, 8).map(e => {
      const by   = e.triggeredBy ? ` · <@${e.triggeredBy}>` : '';
      const note = e.notes && ['REJECTED', 'KICKED'].includes(e.type) ? ` — ${clip(e.notes.replace(/^Reason:\s*/i, ''), 60)}` : '';
      return `<t:${unix(e.at)}:d> **${e.type}**${by}${note}`;
    });
    embed.addFields({ name: '🕘 Recent Activity', value: clip(lines.join('\n'), 1024) });
  }

  return embed;
}

function buildDossierComponents(guildId, userId, { rejectionCount, hasApprovedSubmission }) {
  const buttons = [];
  if (rejectionCount > 0) {
    buttons.push(new ButtonBuilder().setCustomId(`verif:mod:history:${guildId}:${userId}`)
      .setLabel(`📜 Rejection History (${rejectionCount})`).setStyle(ButtonStyle.Secondary));
  }
  if (hasApprovedSubmission) {
    buttons.push(new ButtonBuilder().setCustomId(`verif:rl:approved:${guildId}:${userId}`)
      .setLabel('📄 Approved Submission').setStyle(ButtonStyle.Secondary));
  }
  buttons.push(new ButtonBuilder().setURL(`https://discord.com/users/${userId}`)
    .setLabel('🔎 View Profile').setStyle(ButtonStyle.Link));
  return [new ActionRowBuilder().addComponents(...buttons)];
}

function buildApprovedSubmissionEmbed(member, config, user) {
  const embed = new EmbedBuilder()
    .setColor(COLORS.GREEN)
    .setTitle('📄 Approved Submission')
    .setDescription(`<@${member.discord_user_id}>${user ? ` · ${user.tag}` : ''}`);
  if (member.verified_at) embed.setTimestamp(new Date(member.verified_at));

  addSubmissionFields(embed, {
    intro:             member.intro,
    contentPreference: member.content_preference,
    selectedRoles:     member.selected_roles,
  }, config);
  return embed;
}

module.exports = {
  STATUS_LABELS,
  PERIOD_LABELS,
  describeFilters,
  buildListEmbed,
  buildListComponents,
  buildLauncherEmbed,
  buildLauncherComponents,
  buildStartModal,
  buildFiltersModal,
  buildDossierEmbed,
  buildDossierComponents,
  buildApprovedSubmissionEmbed,
};
