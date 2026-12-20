// ============================================================
// CHRISTMAS THEME PACK — everything the theme changes, in one place
//
// The theme service reads only this object, so a second pack (Diwali, Holi…)
// is a new file with the same shape, not new code.
// ============================================================

const path = require('path');

const ASSET_DIR = path.join(__dirname, '..', '..', 'assets', 'theme', 'christmas');

const COLORS = {
  RED:   0xC0392B,
  GREEN: 0x1E8449,
  GOLD:  0xD4AC0D,
};

module.exports = {
  key:   'christmas',
  label: 'Christmas',
  emoji: '🎄',

  colors: COLORS,

  // Solid role colors, used in this order down the role list
  roleColors: [COLORS.RED, COLORS.GREEN, COLORS.GOLD],
  // Gradient pairs, used instead when the server has ENHANCED_ROLE_COLORS (boost level 2+)
  roleGradients: [
    [COLORS.RED, COLORS.GREEN],
    [COLORS.GREEN, COLORS.GOLD],
    [COLORS.GOLD, COLORS.RED],
  ],
  // Given to hoisted roles that have no icon yet, when the server has ROLE_ICONS (boost level 2+)
  roleIcons: ['🎅', '🎄', '⛄', '🎁', '❄️', '🔔', '⭐', '🦌'],

  channelPrefix: {
    text:     '❄・',
    voice:    '🔔・',
    category: '🎄 ',
  },

  nicknamePrefix: '🎅 ',

  // Where the hat sits on a square icon, as fractions of its side (Harshit picked
  // "tilted right" on Dec 21 2026). The hat art itself is already turned 10° right.
  hatPlacement: { width: 0.50, x: 0.40, y: 0.02 },

  // Neutral embed colors swap to these while the theme is on. Status colors
  // (approved green, rejected red, pending yellow) never change, so mods can still read them.
  embedColor: COLORS.RED,
  embedFooterPrefix: '🎄 Merry Christmas • ',

  assets: {
    dir:           ASSET_DIR,
    hat:           path.join(ASSET_DIR, 'santa-hat.png'),
    defaultIcon:   path.join(ASSET_DIR, 'default-icon.png'),
    defaultBanner: path.join(ASSET_DIR, 'default-banner.png'),
    sound:         path.join(ASSET_DIR, 'jingle-bells.ogg'),
    emoji: [
      'xmas_tree', 'xmas_santa', 'xmas_snowman', 'xmas_gift',
      'xmas_bell', 'xmas_snowflake', 'xmas_reindeer', 'xmas_star',
    ].map(name => ({ name, file: path.join(ASSET_DIR, 'emoji', `${name}.png`) })),
  },

  sound: { name: 'Jingle Bells', emojiName: '🔔', volume: 0.6 },
};
