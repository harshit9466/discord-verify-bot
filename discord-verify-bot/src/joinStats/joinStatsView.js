// ============================================================
// JOIN STATS — view. Pure functions: stats in, embed out (no Discord or DB calls here).
// ============================================================

const { EmbedBuilder } = require('discord.js');
const { SOURCE } = require('../utils/inviteTracker');
const { howFoundLabel, NO_ANSWER } = require('../utils/howFoundClassifier');

const COLOR       = 0x5865F2;
const LABEL_WIDTH = 20;
const MAX_SOURCE_ROWS   = 8;
const MAX_HOWFOUND_ROWS = 10;
const MAX_NUDGES  = 3;

const PERIOD_TEXT = {
  '1': 'Last 24 hours', '7': 'Last 7 days', '30': 'Last 30 days', '90': 'Last 90 days', all: 'All time',
};

const TRACKING_OFF_TEXT = {
  missing_permission: 'the bot is missing the **Manage Server** permission, which Discord requires to read invite usage',
  error:              'Discord returned an error while reading invites (see the bot logs)',
};

const pct = (part, whole) => (whole > 0 ? `${Math.round((part / whole) * 100)}%` : '–');
const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;

function clip(text, width) {
  const value = String(text);
  return value.length > width ? `${value.slice(0, width - 1)}…` : value;
}

// First column left-aligned, the rest right-aligned, wrapped in a code block so columns line up
function table(headers, rows) {
  const widths = headers.map((header, i) =>
    i === 0 ? LABEL_WIDTH : Math.max(header.length, ...rows.map(row => String(row[i]).length)));
  const line = cells => cells
    .map((cell, i) => (i === 0 ? String(cell).padEnd(widths[i]) : String(cell).padStart(widths[i])))
    .join(' ');
  return ['```', line(headers), ...rows.map(line), '```'].join('\n');
}

function sourceLabel(row) {
  switch (row.type) {
    case SOURCE.VANITY:    return 'Vanity URL';
    case SOURCE.UNKNOWN:   return 'Unknown';
    case SOURCE.AMBIGUOUS: return 'Joined together*';
    default: {
      const suffix = row.labelled && row.codes > 1 ? ` ×${row.codes}` : '';
      return clip(`${row.key}${suffix}`, LABEL_WIDTH);
    }
  }
}

function outcomeCells(row) {
  return [row.joins, pct(row.verified, row.joins), pct(row.rejected, row.joins), pct(row.leftUnverified, row.joins)];
}

function sum(rows, key) {
  return rows.reduce((total, row) => total + row[key], 0);
}

function rollUp(rows, label) {
  const total = { joins: sum(rows, 'joins'), verified: sum(rows, 'verified'), rejected: sum(rows, 'rejected'), leftUnverified: sum(rows, 'leftUnverified') };
  return [label, ...outcomeCells(total)];
}

function buildSourceTable(sources) {
  const shown = sources.slice(0, MAX_SOURCE_ROWS);
  const rest  = sources.slice(MAX_SOURCE_ROWS);
  const rows  = shown.map(row => [sourceLabel(row), ...outcomeCells(row)]);
  if (rest.length > 0) rows.push(rollUp(rest, `Other (${rest.length})`));
  rows.push(rollUp(sources, 'All new members'));
  return table(['Source', 'Joins', 'Verif', 'Rej', 'Left'], rows);
}

function buildHowFoundTable(rows) {
  const answered = rows.filter(row => row.category !== NO_ANSWER);
  const total = sum(answered, 'members');
  const shown = answered.slice(0, MAX_HOWFOUND_ROWS);
  const rest  = answered.slice(MAX_HOWFOUND_ROWS);

  const cells = row => [clip(howFoundLabel(row.category), LABEL_WIDTH), row.members, pct(row.members, total), pct(row.verified, row.members)];
  const lines = shown.map(cells);
  if (rest.length > 0) {
    lines.push(['Other answers', sum(rest, 'members'), pct(sum(rest, 'members'), total), pct(sum(rest, 'verified'), sum(rest, 'members'))]);
  }
  return { text: table(['Answer', 'Members', 'Share', 'Verif'], lines), answered: total };
}

function trackingNotice(status, trackingSince, periodStart) {
  if (!status.active) {
    const why = TRACKING_OFF_TEXT[status.reason] ?? 'it has not started yet';
    return `⚠️ **Invite tracking is OFF:** ${why}. Joins right now are saved as "Unknown".`;
  }
  if (!trackingSince) return 'Invite tracking is on, but no joins have been recorded yet.';

  const since = `<t:${Math.floor(trackingSince.getTime() / 1000)}:D>`;
  const partial = periodStart === null || periodStart < trackingSince;
  return partial
    ? `Invite tracking has data since ${since} — joins before that have no source.`
    : `Invite tracking on since ${since}.`;
}

function unlabelledNudges(sources) {
  return sources
    .filter(row => row.type === SOURCE.INVITE && !row.labelled)
    .slice(0, MAX_NUDGES)
    .map(row => `\`${row.code}\` — ${plural(row.joins, 'join')}${row.inviterTag ? `, made by ${row.inviterTag}` : ''}`);
}

/**
 * @param periodKey  '1' | '7' | '30' | '90' | 'all'
 * @param stats      { source: getSourceStats(), howFound: getHowFoundStats() }
 * @param status     inviteTracker.getStatus()
 * @param periodStart Date | null
 */
function buildJoinStatsEmbed({ periodKey, stats, status, periodStart }) {
  const { source, howFound } = stats;
  const embed = new EmbedBuilder()
    .setColor(COLOR)
    .setTitle('📈 Join Sources')
    .setFooter({ text: `${PERIOD_TEXT[periodKey] ?? 'Custom period'} • Verif / Rej / Left = share of those members' current status` });

  const lines = [
    `**${PERIOD_TEXT[periodKey] ?? 'Custom period'}** — **${plural(source.newJoins, 'new member')}** · **${plural(source.rejoins, 'rejoin')}**`,
    trackingNotice(status, source.trackingSince, periodStart),
  ];
  if (source.newJoins > 0) {
    lines.push(`Source known for **${source.attributed}** of ${source.newJoins} new joins (${pct(source.attributed, source.newJoins)}).`);
  }
  embed.setDescription(lines.join('\n'));

  if (source.sources.length > 0) {
    embed.addFields({ name: '🔗 Joined via', value: buildSourceTable(source.sources) });
    const nudges = unlabelledNudges(source.sources);
    if (nudges.length > 0) {
      embed.addFields({
        name:  '🏷️ Unnamed invites with the most joins',
        value: `${nudges.join('\n')}\nName one with \`/invite-label set\` so it reads as e.g. "Reddit".`,
      });
    }
    if (source.sources.some(row => row.type === SOURCE.AMBIGUOUS)) {
      embed.addFields({ name: '* Joined together', value: 'Several people joined at the same moment through different invites, so they could not be told apart.' });
    }
  }

  const totalMembers = sum(howFound, 'members');
  if (totalMembers > 0) {
    const found = buildHowFoundTable(howFound);
    const unanswered = totalMembers - found.answered;
    const note = unanswered > 0 ? `\n${unanswered} of ${totalMembers} haven't answered yet (they left or haven't reached the intro form).` : '';
    embed.addFields({
      name:  `🔍 How they found us — ${found.answered} answers`,
      value: found.answered > 0
        ? `${found.text}\nAnswers to the intro form's "How did you find our server?"${note}`
        : `Nobody in this period has answered the intro form's "How did you find our server?" yet.`,
    });
  }

  return embed;
}

module.exports = { buildJoinStatsEmbed, PERIOD_TEXT };
