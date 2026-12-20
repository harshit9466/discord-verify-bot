// ============================================================
// THEME VIEW — the 🎄 Theme card a mod opens from the mod panel
// customId prefix: verif:th:{action}:{guildId}
// ============================================================

const { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');
const { STATUS } = require('./themeState');

const COLOR = { RED: 0xC0392B, GREEN: 0x1E8449, GREY: 0x5865F2, FAIL: 0xED4245 };
const STATUS_ICON = { done: '✅', partial: '⚠️', skipped: '⏭️', failed: '❌' };

function button(id, label, style = ButtonStyle.Secondary, disabled = false) {
  return new ButtonBuilder().setCustomId(id).setLabel(label).setStyle(style).setDisabled(disabled);
}

function rows(guildId, status, busy) {
  const isOff = status === STATUS.OFF;
  return [new ActionRowBuilder().addComponents(
    isOff
      ? button(`verif:th:on:${guildId}`, '🎄 Turn on', ButtonStyle.Success, busy)
      : button(`verif:th:off:${guildId}`, '↩️ Turn off', ButtonStyle.Danger, busy),
    button(`verif:th:view:${guildId}`, '🔄 Refresh'),
  )];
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
function buildCard({ guildId, pack, row, status, previewParts, busy, renameWaitMin }) {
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
    lines.push('');
    lines.push('Turning it off puts back every name, color, image and nickname it changed and removes the emoji and sound it added. Anything a mod changed by hand meanwhile is left alone.');
    if (renameWaitMin > 0) {
      lines.push(`\n⏱️ Discord allows 2 renames per channel every 10 minutes, so if you turn it off now the channel names will take up to ${renameWaitMin} more minute${renameWaitMin === 1 ? '' : 's'} to come back.`);
    }
  }

  if (status === STATUS.OFF && lastChangeLine(row)) lines.push(`\n${lastChangeLine(row)}`);
  embed.setDescription(lines.join('\n').slice(0, 4000));
  embed.setFooter({ text: 'Only members with Manage Server can turn the theme on or off.' });
  return { content: '', embeds: [embed], components: rows(guildId, status, busy) };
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

function buildResult(guildId, pack, turningOn, results, complete = true) {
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
    components: rows(guildId, turningOn || !complete ? STATUS.ON : STATUS.OFF, false),
  };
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
    components: [new ActionRowBuilder().addComponents(button(`verif:th:view:${guildId}`, '🔄 Refresh'))],
  };
}

module.exports = { buildCard, buildWorking, buildResult, buildLogText, buildError };
