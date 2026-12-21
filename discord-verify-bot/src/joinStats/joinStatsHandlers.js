// ============================================================
// JOIN STATS — /join-stats and /invite-label. Moderator-only, replies are ephemeral.
// ============================================================

const { MessageFlags, EmbedBuilder } = require('discord.js');
const logger = require('../utils/logger');
const { isModerator } = require('../utils/permissions');
const inviteTracker = require('../utils/inviteTracker');
const joinSourceRepo = require('../db/joinSourceRepository');
const { buildJoinStatsEmbed } = require('./joinStatsView');

const EPHEMERAL = MessageFlags.Ephemeral;
const DAY_MS = 86400000;
const MAX_LABEL_LENGTH = 40;
const MAX_LISTED_INVITES = 20;
const COLOR = 0x5865F2;

function denyUnlessMod(interaction) {
  if (!interaction.guildId) {
    interaction.reply({ content: 'Use this command inside the server.', flags: EPHEMERAL }).catch(() => {});
    return true;
  }
  if (isModerator(interaction)) return false;
  interaction.reply({ content: 'This command is for moderators only.', flags: EPHEMERAL }).catch(() => {});
  return true;
}

// Accepts a bare code or any invite URL form: abc123, discord.gg/abc123, https://discord.com/invite/abc123
function parseInviteCode(raw) {
  const match = String(raw ?? '').trim().match(/(?:discord(?:app)?\.com\/invite\/|discord\.gg\/|^)([A-Za-z0-9-]{2,40})\/?$/);
  return match ? match[1] : null;
}

function cleanLabel(raw) {
  return String(raw ?? '').replace(/[`\r\n]+/g, ' ').trim().slice(0, MAX_LABEL_LENGTH);
}

// ---------------------------------------------------------------- /join-stats

async function cmd_joinStats(interaction) {
  if (denyUnlessMod(interaction)) return;
  await interaction.deferReply({ flags: EPHEMERAL });

  try {
    const periodKey   = interaction.options.getString('period') ?? '30';
    const periodStart = periodKey === 'all' ? null : new Date(Date.now() - Number(periodKey) * DAY_MS);

    const [source, howFound] = await Promise.all([
      joinSourceRepo.getSourceStats(interaction.guildId, periodStart),
      joinSourceRepo.getHowFoundStats(interaction.guildId, periodStart),
    ]);

    const embed = buildJoinStatsEmbed({
      periodKey,
      stats: { source, howFound },
      status: inviteTracker.getStatus(interaction.guildId),
      periodStart,
    });
    await interaction.editReply({ embeds: [embed] });
  } catch (err) {
    logger.error('/join-stats failed:', { error: err.message });
    await interaction.editReply({ content: `Could not load join stats: ${err.message}` }).catch(() => {});
  }
}

// ---------------------------------------------------------------- /invite-label

async function cmd_inviteLabel(interaction) {
  if (denyUnlessMod(interaction)) return;

  try {
    const sub = interaction.options.getSubcommand();
    if      (sub === 'set')    await labelSet(interaction);
    else if (sub === 'remove') await labelRemove(interaction);
    else                       await labelList(interaction);
  } catch (err) {
    logger.error('/invite-label failed:', { error: err.message });
    const payload = { content: `Something went wrong: ${err.message}`, flags: EPHEMERAL };
    if (interaction.deferred || interaction.replied) await interaction.followUp(payload).catch(() => {});
    else await interaction.reply(payload).catch(() => {});
  }
}

async function labelSet(interaction) {
  const code  = parseInviteCode(interaction.options.getString('code'));
  const label = cleanLabel(interaction.options.getString('name'));
  if (!code)  return interaction.reply({ content: '❌ That doesn’t look like an invite code or link.', flags: EPHEMERAL });
  if (!label) return interaction.reply({ content: '❌ Give the invite a name (1–40 characters).', flags: EPHEMERAL });

  await joinSourceRepo.setLabel(interaction.guildId, code, label, interaction.user.id);

  const known = inviteTracker.listInvites(interaction.guildId).some(invite => invite.code === code);
  const note = known ? '' : '\n_The bot doesn’t see this code among its current invites. That’s fine for an old or deleted invite — otherwise check for a typo._';
  await interaction.reply({ content: `✅ \`${code}\` is now called **${label}** in join stats.${note}`, flags: EPHEMERAL });
}

async function labelRemove(interaction) {
  const code = parseInviteCode(interaction.options.getString('code'));
  if (!code) return interaction.reply({ content: '❌ That doesn’t look like an invite code or link.', flags: EPHEMERAL });

  const removed = await joinSourceRepo.removeLabel(interaction.guildId, code);
  await interaction.reply({
    content: removed ? `🗑️ Removed the name for \`${code}\`.` : `\`${code}\` had no name.`,
    flags: EPHEMERAL,
  });
}

async function labelList(interaction) {
  const status = inviteTracker.getStatus(interaction.guildId);
  if (!status.active) {
    return interaction.reply({
      content: '⚠️ Invite tracking is off, so there is no invite list. The bot needs the **Manage Server** permission.',
      flags: EPHEMERAL,
    });
  }

  const labels  = await joinSourceRepo.getLabels(interaction.guildId);
  const invites = inviteTracker.listInvites(interaction.guildId);
  if (invites.length === 0) {
    return interaction.reply({ content: 'There are no active invites on this server.', flags: EPHEMERAL });
  }

  const lines = invites.slice(0, MAX_LISTED_INVITES).map(invite => {
    const channel = invite.channelId ? interaction.guild?.channels.cache.get(invite.channelId) : null;
    const parts = [
      `\`${invite.code}\``,
      `${invite.uses} uses`,
      invite.inviterTag ? `by ${invite.inviterTag}` : null,
      channel ? `#${channel.name}` : null,
    ].filter(Boolean);
    const label = labels.get(invite.code);
    return `${parts.join(' · ')}${label ? ` → **${label}**` : ''}`;
  });
  if (invites.length > MAX_LISTED_INVITES) lines.push(`_…and ${invites.length - MAX_LISTED_INVITES} more_`);

  const embed = new EmbedBuilder()
    .setColor(COLOR)
    .setTitle('🔗 Invites the bot is tracking')
    .setDescription(lines.join('\n'))
    .setFooter({ text: 'Name one with /invite-label set code:… name:…' });
  await interaction.reply({ embeds: [embed], flags: EPHEMERAL });
}

module.exports = { cmd_joinStats, cmd_inviteLabel, parseInviteCode, cleanLabel };
