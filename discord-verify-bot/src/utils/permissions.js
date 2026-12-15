const { PermissionFlagsBits } = require('discord.js');

// Same rule every mod-only action in this bot uses: Manage Roles or Administrator
function isModerator(interaction) {
  return Boolean(
    interaction.memberPermissions?.has(PermissionFlagsBits.ManageRoles) ||
    interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)
  );
}

module.exports = { isModerator };
