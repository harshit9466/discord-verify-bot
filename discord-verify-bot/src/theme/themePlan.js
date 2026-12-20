// ============================================================
// THEME PLAN — pure functions that decide what the theme changes
//
// No discord.js and no I/O here, so every rule is unit tested (test/themePlan.test.js).
// The service turns guild objects into the plain shapes these functions take.
// ============================================================

const CHANNEL_NAME_MAX = 100;
const NICKNAME_MAX     = 32;

// Discord's per-tier limits (static emoji slots and soundboard slots)
const EMOJI_SLOTS      = [50, 100, 150, 250];
const SOUNDBOARD_SLOTS = [8, 24, 36, 48];

function clip(text, max) {
  const chars = Array.from(text); // never cut an emoji in half
  return chars.length > max ? chars.slice(0, max).join('') : text;
}

/**
 * Themed name for a channel, or null when it already carries the prefix
 * (a second "turn on" must not stack prefixes).
 * kind: 'text' | 'voice' | 'category'
 */
function themedChannelName(kind, name, pack) {
  const prefix = pack.channelPrefix[kind];
  if (!prefix || name.startsWith(prefix)) return null;
  return clip(prefix + name, CHANNEL_NAME_MAX);
}

function themedNickname(currentDisplayName, pack) {
  if (currentDisplayName.startsWith(pack.nicknamePrefix)) return null;
  return clip(pack.nicknamePrefix + currentDisplayName, NICKNAME_MAX);
}

function freeSlots(limits, premiumTier, used) {
  const limit = limits[Math.min(Math.max(premiumTier ?? 0, 0), limits.length - 1)];
  return Math.max(0, limit - used);
}

function normalizeColors(colors) {
  return {
    primaryColor:   colors?.primaryColor ?? 0,
    secondaryColor: colors?.secondaryColor ?? null,
    tertiaryColor:  colors?.tertiaryColor ?? null,
  };
}

// A gradient or holographic role. Without ENHANCED_ROLE_COLORS (boost level 2) Discord
// refuses to set those extra colors, so such a role's look can't be put back exactly.
function hasExtraColors(colors) {
  const c = normalizeColors(colors);
  return c.secondaryColor !== null || c.tertiaryColor !== null;
}

function sameColors(a, b) {
  const x = normalizeColors(a);
  const y = normalizeColors(b);
  return x.primaryColor === y.primaryColor
    && x.secondaryColor === y.secondaryColor
    && x.tertiaryColor === y.tertiaryColor;
}

/**
 * Role changes for the theme.
 * roles: [{ id, position, managed, editable, hoist, colors, icon, unicodeEmoji }]
 *   (the @everyone role must already be left out)
 * features: { enhancedColors: boolean, roleIcons: boolean }
 *
 * Only roles that already show a color get a festive one: an uncolored role shows
 * no color in chat, so coloring it would change how the server looks for good.
 */
function planRoleChanges(roles, pack, features) {
  const usable = roles
    .filter(r => !r.managed && r.editable)
    .sort((a, b) => b.position - a.position);

  const changes = new Map();
  const entryFor = role => {
    if (!changes.has(role.id)) {
      changes.set(role.id, {
        roleId: role.id,
        before: { colors: normalizeColors(role.colors), unicodeEmoji: role.unicodeEmoji ?? null },
        after:  {},
      });
    }
    return changes.get(role.id);
  };

  usable
    .filter(r => normalizeColors(r.colors).primaryColor !== 0)
    // Recoloring a gradient role on a server that can't set gradients would lose its gradient for good
    .filter(r => features.enhancedColors || !hasExtraColors(r.colors))
    .forEach((role, i) => {
      const colors = features.enhancedColors
        ? (([p, s]) => ({ primaryColor: p, secondaryColor: s, tertiaryColor: null }))(pack.roleGradients[i % pack.roleGradients.length])
        : { primaryColor: pack.roleColors[i % pack.roleColors.length], secondaryColor: null, tertiaryColor: null };
      if (!sameColors(colors, role.colors)) entryFor(role).after.colors = colors;
    });

  if (features.roleIcons) {
    usable
      .filter(r => r.hoist && !r.icon && !r.unicodeEmoji)
      .forEach((role, i) => {
        entryFor(role).after.unicodeEmoji = pack.roleIcons[i % pack.roleIcons.length];
      });
  }

  return [...changes.values()];
}

/**
 * What to put back for one role on turn-off. Only fields still holding the themed value
 * are restored, so a color a mod picked by hand while the theme was on is kept.
 * features: what the server can set now ({ enhancedColors }). A gradient role on a server
 * that has since lost ENHANCED_ROLE_COLORS gets its main color back (all Discord shows there)
 * and is reported as flattened.
 * Returns { edit, keptByHand, flattened } where edit is null when nothing needs to change.
 */
function planRoleRestore(change, current, features = { enhancedColors: true }) {
  const edit = {};
  let keptByHand = false;
  let flattened = false;
  if (change.after.colors) {
    if (sameColors(current.colors, change.after.colors)) {
      const before = normalizeColors(change.before.colors);
      if (!features.enhancedColors && hasExtraColors(before)) {
        edit.colors = { primaryColor: before.primaryColor, secondaryColor: null, tertiaryColor: null };
        flattened = true;
      } else {
        edit.colors = before;
      }
    } else {
      keptByHand = true;
    }
  }
  if (change.after.unicodeEmoji) {
    if ((current.unicodeEmoji ?? null) === change.after.unicodeEmoji && !current.icon) edit.unicodeEmoji = change.before.unicodeEmoji;
    else keptByHand = true;
  }
  return { edit: Object.keys(edit).length ? edit : null, keptByHand, flattened };
}

// ---- Hat placement (fractions of the icon's side) ----
const HAT_LIMITS = { width: [0.2, 1.0], x: [-0.3, 0.9], y: [-0.3, 0.8] };
const HAT_STEP = { move: 0.03, size: 0.04 };

function clampPlacement(p) {
  const clamp = (v, [lo, hi]) => Math.round(Math.min(Math.max(Number(v) || 0, lo), hi) * 1000) / 1000;
  return { width: clamp(p.width, HAT_LIMITS.width), x: clamp(p.x, HAT_LIMITS.x), y: clamp(p.y, HAT_LIMITS.y) };
}

/**
 * One adjuster step. Resizing keeps the hat's centre where it is, so a mod can size it
 * without re-aiming it. op: left | right | up | down | bigger | smaller
 */
function moveHat(placement, op) {
  const p = { ...placement };
  const { move, size } = HAT_STEP;
  if (op === 'left') p.x -= move;
  else if (op === 'right') p.x += move;
  else if (op === 'up') p.y -= move;
  else if (op === 'down') p.y += move;
  else if (op === 'bigger' || op === 'smaller') {
    const d = op === 'bigger' ? size : -size;
    const next = clampPlacement({ ...p, width: p.width + d }).width;
    const grew = next - p.width;
    p.x -= grew / 2;
    p.y -= grew / 2 * 0.75; // the hat is about 3:4 tall to wide
    p.width = next;
  }
  return clampPlacement(p);
}

module.exports = {
  HAT_LIMITS,
  clampPlacement,
  moveHat,
  CHANNEL_NAME_MAX,
  NICKNAME_MAX,
  EMOJI_SLOTS,
  SOUNDBOARD_SLOTS,
  themedChannelName,
  themedNickname,
  freeSlots,
  sameColors,
  normalizeColors,
  hasExtraColors,
  planRoleChanges,
  planRoleRestore,
};
