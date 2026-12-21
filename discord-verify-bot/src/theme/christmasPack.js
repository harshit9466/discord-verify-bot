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

  // Hat styles a mod can pick on the theme card. Each hat image is already turned to its
  // angle; placement is where it sits on a square icon, as fractions of its side.
  hatStyles: {
    left:     { label: 'Tilted left',  file: path.join(ASSET_DIR, 'santa-hat-left.png'),     placement: { width: 0.56, x: 0.05, y: 0.0 } },
    straight: { label: 'Straight',     file: path.join(ASSET_DIR, 'santa-hat-straight.png'), placement: { width: 0.58, x: 0.21, y: -0.02 } },
    right:    { label: 'Tilted right', file: path.join(ASSET_DIR, 'santa-hat-right.png'),    placement: { width: 0.50, x: 0.40, y: 0.02 } },
  },
  defaultHatStyle: 'right',

  // Neutral embed colors swap to these while the theme is on. Status colors
  // (approved green, rejected red, pending yellow) never change, so mods can still read them.
  embedColor: COLORS.RED,
  embedFooterPrefix: '🎄 Merry Christmas • ',

  assets: {
    dir:           ASSET_DIR,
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
