// ============================================================
// DEPLOY COMMANDS — Slash commands Discord pe register karta hai
//
// Yeh script SIRF EK BAAR chalao jab:
//   - Pehli baar bot setup karo
//   - Koi nayi slash command add/edit karo
//
// Run karo: node src/deploy-commands.js
//
// NOTE: Discord mein slash commands registered hone mein
//       upto 1 hour lag sakti hai (usually instant hota hai)
// ============================================================

require('dotenv').config();

const { REST, Routes, SlashCommandBuilder, InteractionContextType, PermissionFlagsBits } = require('discord.js');
const logger = require('./utils/logger');
const { REJECTION_PRESETS } = require('./utils/rejectionPresets');

const PERIOD_CHOICES = [
  { name: 'Last 24 hours', value: '1' },
  { name: 'Last 7 days',   value: '7' },
  { name: 'Last 30 days',  value: '30' },
  { name: 'Last 90 days',  value: '90' },
  { name: 'All time',      value: 'all' },
];
const CONTENT_CHOICES = [
  { name: 'SFW only',    value: 'SFW' },
  { name: 'SFW + NSFW',  value: 'NSFW' },
  { name: 'NSFW only',   value: 'NSFW_ONLY' },
];
const REJECTED_STATUS_CHOICES = [
  { name: 'Still rejected (not resubmitted)', value: 'REJECTED' },
  { name: 'Resubmitted — awaiting review',    value: 'AWAITING_MOD' },
  { name: 'Approved since',                   value: 'VERIFIED' },
  { name: 'Left the server',                  value: 'LEFT_UNVERIFIED' },
];

// Filters shared by /review-log rejected and /review-log verified
function addCommonFilters(sub, modLabel) {
  return sub
    .addUserOption(o => o.setName('member').setDescription('Only this member'))
    .addStringOption(o => o.setName('name').setDescription('Name, username or user ID (also matches the name they submitted)'))
    .addUserOption(o => o.setName('mod').setDescription(modLabel))
    .addStringOption(o => o.setName('period').setDescription('Date range').addChoices(...PERIOD_CHOICES))
    .addStringOption(o => o.setName('from').setDescription('From date, YYYY-MM-DD (UTC) — overrides period'))
    .addStringOption(o => o.setName('to').setDescription('To date, YYYY-MM-DD (UTC), inclusive'))
    .addIntegerOption(o => o.setName('min_rejections').setDescription('Only members rejected at least this many times').setMinValue(1).setMaxValue(99))
    .addStringOption(o => o.setName('content').setDescription('Content preference').addChoices(...CONTENT_CHOICES))
    .addRoleOption(o => o.setName('role').setDescription('Member selected / was given this role'));
}

// ---- Define all slash commands ----
// Phase 1 mein sirf basic commands hain
// Phase 2 mein /config, /stats, /verify-check etc. add honge
const commands = [

  // /ping — bot online hai check karne ke liye
  new SlashCommandBuilder()
    .setName('ping')
    .setDescription('Check if the bot is online and responding'),

  // /verify-me — Manually verification restart karne ke liye (user command)
  new SlashCommandBuilder()
    .setName('verify-me')
    .setDescription('Restart your verification process (if it got stuck)'),

  // /setup-verify — Verify channel mein persistent verification panel post karo
  // Run once as admin — pin the message afterward
  new SlashCommandBuilder()
    .setName('setup-verify')
    .setDescription('Post the persistent verification panel to the verify channel (Admin only)')
    .setDefaultMemberPermissions('8'), // ADMINISTRATOR permission flag

  // /reload-config — Config file reload karo bina bot restart ke
  new SlashCommandBuilder()
    .setName('reload-config')
    .setDescription('Reload guild config from file (Admin only)')
    .setDefaultMemberPermissions('8'),

  // /setup-mod-panel — Mod panel embed post karo (stats + notification toggle)
  new SlashCommandBuilder()
    .setName('setup-mod-panel')
    .setDescription('Post the mod panel (stats + notifications) in this channel (Admin only)')
    .setDefaultMemberPermissions('8'),

  // /edit-config — Welcome/rules messages edit karo (DB mein store hota hai)
  new SlashCommandBuilder()
    .setName('edit-config')
    .setDescription('Edit welcome and rules messages shown to new members (Admin only)')
    .setDefaultMemberPermissions('8'),

  // /cleanup-left — DB unverified members ko Discord se cross-check karo
  new SlashCommandBuilder()
    .setName('cleanup-left')
    .setDescription('Mark members who left without verifying as LEFT_UNVERIFIED (Admin only)')
    .setDefaultMemberPermissions('8'),

  // /member — one member's full verification file (status, rejections, approval, activity)
  new SlashCommandBuilder()
    .setName('member')
    .setDescription('Open a member’s verification file (Mods only)')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageRoles)
    .setContexts(InteractionContextType.Guild)
    .addUserOption(o => o.setName('member').setDescription('Pick the member'))
    .addStringOption(o => o.setName('search').setDescription('Name, username or user ID — use this if they left the server')),

  // /review-log — search and filter the rejected / verified logs
  new SlashCommandBuilder()
    .setName('review-log')
    .setDescription('Search the rejected or verified log with filters (Mods only)')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageRoles)
    .setContexts(InteractionContextType.Guild)
    .addSubcommand(sub =>
      addCommonFilters(
        sub.setName('rejected').setDescription('Rejected members — one row per member, newest rejection first'),
        'Only rejections made by this mod',
      )
        .addStringOption(o => o.setName('reason').setDescription('Rejection reason contains this text'))
        .addStringOption(o => o.setName('preset').setDescription('Rejected for this standard reason')
          .addChoices(...REJECTION_PRESETS.map(p => ({ name: p.label.slice(0, 100), value: p.code }))))
        .addStringOption(o => o.setName('status').setDescription('Where they stand now').addChoices(...REJECTED_STATUS_CHOICES)))
    .addSubcommand(sub =>
      addCommonFilters(
        sub.setName('verified').setDescription('Verified members — who approved them and when'),
        'Only members approved by this mod',
      )),

  // /join-stats — where new members come from and how they found the server
  new SlashCommandBuilder()
    .setName('join-stats')
    .setDescription('Where new members join from and how they found the server (Mods only)')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageRoles)
    .setContexts(InteractionContextType.Guild)
    .addStringOption(o => o.setName('period').setDescription('Date range (default: last 30 days)').addChoices(...PERIOD_CHOICES)),

  // /invite-label — give an invite code a readable name in /join-stats
  new SlashCommandBuilder()
    .setName('invite-label')
    .setDescription('Name an invite so /join-stats shows e.g. "Reddit" instead of a code (Mods only)')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageRoles)
    .setContexts(InteractionContextType.Guild)
    .addSubcommand(sub => sub
      .setName('set')
      .setDescription('Name an invite')
      .addStringOption(o => o.setName('code').setDescription('Invite code or link, e.g. aBc123 or discord.gg/aBc123').setRequired(true))
      .addStringOption(o => o.setName('name').setDescription('Readable name, e.g. Reddit r/yoursub').setRequired(true).setMaxLength(40)))
    .addSubcommand(sub => sub
      .setName('remove')
      .setDescription('Remove an invite’s name')
      .addStringOption(o => o.setName('code').setDescription('Invite code or link').setRequired(true)))
    .addSubcommand(sub => sub
      .setName('list')
      .setDescription('Show the invites the bot is tracking, with their names')),

].map(cmd => cmd.toJSON());

// ---- Register commands with Discord API ----
const rest = new REST({ version: '10' }).setToken(process.env.DISCORD_TOKEN);

(async () => {
  try {
    logger.info(`Registering ${commands.length} slash commands globally...`);
    logger.info(`(Global commands take up to 1 hour to appear. For testing, use guild-specific deployment.)`);

    // Global deployment (works on all servers)
    await rest.put(
      Routes.applicationCommands(process.env.CLIENT_ID),
      { body: commands },
    );

    logger.info(`✅ Successfully registered ${commands.length} commands!`);
    logger.info(`Commands: ${commands.map(c => '/' + c.name).join(', ')}`);

  } catch (err) {
    logger.error('Failed to register commands:', { error: err.message });
    process.exit(1);
  }
})();
