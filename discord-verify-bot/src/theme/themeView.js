// ============================================================
// THEME VIEW — the 🎄 Theme card a mod opens from the mod panel
// customId prefix: verif:th:{action}:{guildId}
// ============================================================

const { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, StringSelectMenuBuilder, StringSelectMenuOptionBuilder } = require('discord.js');
const { STATUS } = require('./themeState');

const COLOR = { RED: 0xC0392B, GREEN: 0x1E8449, GREY: 0x5865F2, FAIL: 0xED4245 };
const STATUS_ICON = { done: '✅', partial: '⚠️', skipped: '⏭️', failed: '❌' };

function button(id, label, style = ButtonStyle.Secondary, disabled = false) {
  return new ButtonBuilder().setCustomId(id).setLabel(label).setStyle(style).setDisabled(disabled);
}

// Per-part switches. Labels are written for each part a mod can switch on its own.
const PART_BUTTONS = {
  roles: { off: '🎨 Undo role colors', on: '🎨 Bring role colors back', offWhenThemeOff: '🎨 Skip role colors', onWhenThemeOff: '🎨 Include role colors' },
};

// pendingParts: switched-off parts with roles still waiting to be put back after a failure
// Shows the saved pick as selected. Before any pick there is no selection, so choosing
// the default style still fires and redraws (Discord sends nothing for re-picking it).
function hatRow(guildId, pack, currentStyle, busy) {
  const current = pack.hatStyles[currentStyle] ? currentStyle : null;
  return new ActionRowBuilder().addComponents(
    new StringSelectMenuBuilder()
      .setCustomId(`verif:th:hat:${guildId}`)
      .setPlaceholder(`🎅 Santa hat style (default: ${pack.hatStyles[pack.defaultHatStyle].label.toLowerCase()})`)
      .setDisabled(busy)
      .addOptions(Object.entries(pack.hatStyles).map(([key, style]) =>
        new StringSelectMenuOptionBuilder()
          .setValue(key)
          .setLabel(`Hat: ${style.label}`)
          .setEmoji('🎅')
          .setDefault(key === current),
      )),
  );
}

function rows(guildId, status, busy, skippedParts = [], pendingParts = {}, hat = null) {
  const isOff = status === STATUS.OFF;
  const main = new ActionRowBuilder().addComponents(
    isOff
      ? button(`verif:th:on:${guildId}`, '🎄 Turn on', ButtonStyle.Success, busy)
      : button(`verif:th:off:${guildId}`, '↩️ Turn off', ButtonStyle.Danger, busy),
    button(`verif:th:view:${guildId}`, '🔄 Refresh'),
  );
  const partRow = new ActionRowBuilder().addComponents(
    Object.entries(PART_BUTTONS).map(([part, labels]) => {
      const skipped = skippedParts.includes(part);
      if (skipped && pendingParts[part] > 0) {
        return button(`verif:th:part:${part}:off:${guildId}`, `🎨 Finish undo (${pendingParts[part]} left)`, ButtonStyle.Primary, busy);
      }
      const label = skipped
        ? (isOff ? labels.onWhenThemeOff : labels.on)
        : (isOff ? labels.offWhenThemeOff : labels.off);
      return button(`verif:th:part:${part}:${skipped ? 'on' : 'off'}:${guildId}`, label, ButtonStyle.Secondary, busy);
    }),
  );
  if (status !== STATUS.OFF) partRow.addComponents(button(`verif:th:adj:open:${guildId}`, '🎅 Adjust hat', ButtonStyle.Secondary, busy));
  const out = [main, partRow];
  if (hat) out.push(hatRow(guildId, hat.pack, hat.style, busy));
  return out;
}

function lastChangeLine(row) {
  if (!row?.changed_by) return null;
  const when = Math.floor(new Date(row.changed_at).getTime() / 1000);
  return `Last change by <@${row.changed_by}> <t:${when}:R>.`;
}

/**
 * Status card. When the theme is off it lists what turning it on would change;
 * when it is on it shows the last run's results.
 */
function pendingFor(row) {
  const skipped = row?.skipped_parts ?? [];
  return Object.fromEntries(skipped.map(part => [part, row?.snapshot?.[part]?.length ?? 0]));
}

function buildCard({ guildId, pack, row, status, previewParts, busy, renameWaitMin }) {
  const skippedParts = row?.skipped_parts ?? [];
  const embed = new EmbedBuilder().setTitle(`${pack.emoji} ${pack.label} Theme`);
  const lines = [];

  if (busy) {
    embed.setColor(COLOR.GREY);
    lines.push('⏳ A theme change is running right now. Press 🔄 Refresh in a minute.');
  } else if (status === STATUS.OFF) {
    embed.setColor(COLOR.GREEN);
    lines.push('**Off.** Turning it on changes this server only. Everything is saved first and comes back exactly as it was when you turn it off.');
    lines.push('');
    lines.push('**What changes here:**');
    for (const p of previewParts) lines.push(`${p.ok ? '✅' : '⏭️'} ${p.label}: ${p.detail}`);
    lines.push('');
    lines.push('Takes about a minute (channel renames go slowly to stay inside Discord\'s limits).');
  } else {
    embed.setColor(COLOR.RED);
    lines.push(`**On** 🎅 ${lastChangeLine(row) ?? ''}`);
    const last = row?.last_result;
    if (last?.results?.length) {
      lines.push('');
      lines.push(last.action === 'off' ? '**Last turn-off left some parts to retry:**' : '**What it changed:**');
      for (const r of last.results) lines.push(`${STATUS_ICON[r.status] ?? '•'} ${r.label}: ${r.detail}`);
    }
    for (const part of skippedParts) lines.push(`⏭️ ${part === 'roles' ? '🎨 Role colors and icons' : part}: switched off by a mod, back to how they were`);
    lines.push('');
    lines.push('Turning it off puts back every name, color, image and nickname it changed and removes the emoji and sound it added. Anything a mod changed by hand meanwhile is left alone.');
    if (renameWaitMin > 0) {
      lines.push(`\n⏱️ Discord allows 2 renames per channel every 10 minutes, so if you turn it off now the channel names will take up to ${renameWaitMin} more minute${renameWaitMin === 1 ? '' : 's'} to come back.`);
    }
  }

  if (status === STATUS.OFF && lastChangeLine(row)) lines.push(`\n${lastChangeLine(row)}`);
  embed.setDescription(lines.join('\n').slice(0, 4000));
  embed.setFooter({ text: 'Only members with Manage Server can turn the theme on or off.' });
  return { content: '', embeds: [embed], attachments: [], components: rows(guildId, status, busy, skippedParts, pendingFor(row), { pack, style: row?.hat_style }) };
}

function buildWorking(pack, turningOn, step) {
  const what = turningOn ? `Turning on the ${pack.label} theme` : `Turning off the ${pack.label} theme`;
  let text = step?.label ? `Now: ${step.label}` : 'Starting…';
  if (step?.total) text += ` (${step.done} of ${step.total})`;
  return {
    content: '',
    embeds: [new EmbedBuilder().setColor(COLOR.GREY).setTitle(`⏳ ${what}…`).setDescription(`${text}\n\nPlease keep this open; the result shows here and in the log channel.`)],
    components: [],
  };
}

function buildResult(guildId, pack, turningOn, results, complete = true, skippedParts = [], hatStyle = null) {
  const title = turningOn
    ? `${pack.emoji} ${pack.label} theme is on`
    : complete ? `↩️ ${pack.label} theme is off` : `⚠️ ${pack.label} theme is partly off`;
  const lines = results.map(r => `${STATUS_ICON[r.status] ?? '•'} ${r.label}: ${r.detail}`);
  if (!turningOn && !complete) lines.push('\nPress ↩️ Turn off again to retry what\'s left.');
  return {
    content: '',
    embeds: [new EmbedBuilder()
      .setColor(turningOn ? COLOR.RED : complete ? COLOR.GREEN : COLOR.FAIL)
      .setTitle(title)
      .setDescription(lines.join('\n').slice(0, 4000) || 'Nothing to change.')],
    components: rows(guildId, turningOn || !complete ? STATUS.ON : STATUS.OFF, false, skippedParts, {}, { pack, style: hatStyle }),
  };
}

function buildPartWorking(label, enabled) {
  return {
    content: '',
    embeds: [new EmbedBuilder().setColor(COLOR.GREY).setTitle(`⏳ ${enabled ? 'Bringing back' : 'Undoing'} ${label.replace(/^\S+\s/, '').toLowerCase()}…`).setDescription('This takes a few seconds.')],
    components: [],
  };
}

function buildPartResult(guildId, { pack, enabled, themeOn, result }, status, row) {
  const skippedParts = row?.skipped_parts ?? [];
  const what = result.label.replace(/^\S+\s/, '');
  const title = themeOn
    ? `${result.status === 'failed' || result.status === 'partial' ? '⚠️' : '✅'} ${what} ${enabled ? 'brought back' : 'put back to how they were'}`
    : `✅ ${what} will be ${enabled ? 'included' : 'skipped'} next time`;
  const lines = [`${STATUS_ICON[result.status] ?? '•'} ${result.detail}`];
  if (!enabled) lines.push(`\nThe rest of the ${pack.label} theme stays as it is. Turning the theme on again later skips this part until someone brings it back.`);
  return {
    content: '',
    embeds: [new EmbedBuilder().setColor(result.status === 'failed' ? COLOR.FAIL : COLOR.GREEN).setTitle(title).setDescription(lines.join('\n'))],
    components: rows(guildId, status, false, skippedParts, pendingFor(row), { pack, style: row?.hat_style }),
  };
}

function buildHatWorking(style) {
  return {
    content: '',
    embeds: [new EmbedBuilder().setColor(COLOR.GREY).setTitle(`⏳ Changing the santa hat to ${style.label.toLowerCase()}…`).setDescription('This takes a few seconds.')],
    attachments: [],
    components: [],
  };
}

function buildHatResult(guildId, { pack, style, themeOn, results }, status, row) {
  const lines = results.map(r => `${STATUS_ICON[r.status] ?? '•'} ${r.label}: ${r.detail}`);
  const anyDone = results.some(r => r.status === 'done');
  const title = !themeOn
    ? `🎅 Hat set to ${style.label.toLowerCase()} for next time`
    : anyDone ? '🎅 Hat updated' : results.some(r => r.status === 'failed') ? '⚠️ Hat not changed' : '🎅 Hat saved, nothing to redraw';
  let description = themeOn ? lines.join('\n') : 'The theme is off, so nothing changed now. This hat is used the next time it is turned on.';
  if (anyDone) description += '\n\nDiscord can take a minute to show the new image everywhere.';
  return {
    content: '',
    embeds: [new EmbedBuilder().setColor(anyDone || !themeOn ? COLOR.GREEN : COLOR.GREY).setTitle(title).setDescription(description)],
    attachments: [],
    components: rows(guildId, status, false, row?.skipped_parts ?? [], pendingFor(row), { pack, style: row?.hat_style }),
  };
}

// ---- Hat adjuster: a live preview of the server icon and buttons to move the hat ----
const PREVIEW_NAME = 'hat-preview.png';

function buildHatAdjuster(guildId, { previewPng, placement, styleLabel, notice = null }) {
  const pct = v => `${Math.round(v * 100)}%`;
  const lines = [
    'Move the hat until it sits on the head, then press **Apply to server icon**. Nothing changes on the server until you do.',
    '',
    `Style: ${styleLabel} · size ${pct(placement.width)} · left ${pct(placement.x)} · top ${pct(placement.y)}`,
    'Discord shows the icon with rounded corners, so keep the hat away from the very corners.',
  ];
  if (notice) lines.unshift(notice, '');
  const embed = new EmbedBuilder()
    .setColor(COLOR.RED)
    .setTitle('🎅 Adjust the santa hat')
    .setDescription(lines.join('\n'))
    .setImage(`attachment://${PREVIEW_NAME}`);
  const op = (name, label, style = ButtonStyle.Secondary) => button(`verif:th:adj:${name}:${guildId}`, label, style);
  return {
    content: '',
    embeds: [embed],
    files: [{ attachment: previewPng, name: PREVIEW_NAME }],
    attachments: [],
    components: [
      new ActionRowBuilder().addComponents(op('left', '⬅️'), op('up', '⬆️'), op('down', '⬇️'), op('right', '➡️')),
      new ActionRowBuilder().addComponents(op('bigger', '➕ Bigger'), op('smaller', '➖ Smaller'), op('reset', '↺ Start over')),
      new ActionRowBuilder().addComponents(op('apply', '✅ Apply to server icon', ButtonStyle.Success), op('back', '↩ Back')),
    ],
  };
}

function buildPartLogText(actorTag, { enabled, themeOn, result }) {
  return `${result.label}: ${enabled ? 'switched back on' : 'switched off'} by ${actorTag}${themeOn ? ` (${result.detail})` : ''}`.slice(0, 1900);
}

function buildLogText(pack, turningOn, actorTag, results, complete = true) {
  const head = turningOn
    ? `${pack.emoji} ${pack.label} theme turned on by ${actorTag}`
    : `↩️ ${pack.label} theme turned off by ${actorTag}${complete ? '' : ' (some parts left to retry)'}`;
  return [head, ...results.map(r => `${STATUS_ICON[r.status] ?? '•'} ${r.label}: ${r.detail}`)].join('\n').slice(0, 1900);
}

function buildError(guildId, text) {
  return {
    content: '',
    embeds: [new EmbedBuilder().setColor(COLOR.FAIL).setTitle('❌ That didn\'t work').setDescription(text)],
    attachments: [],
    components: [new ActionRowBuilder().addComponents(button(`verif:th:view:${guildId}`, '🔄 Refresh'))],
  };
}

module.exports = { buildCard, buildWorking, buildResult, buildLogText, buildError, buildPartWorking, buildPartResult, buildPartLogText, buildHatWorking, buildHatResult, buildHatAdjuster };
