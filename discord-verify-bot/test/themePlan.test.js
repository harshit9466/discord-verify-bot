const test = require('node:test');
const assert = require('node:assert/strict');
const plan = require('../src/theme/themePlan');
const pack = require('../src/theme/christmasPack');

const NO_FEATURES = { enhancedColors: false, roleIcons: false };

function role(id, position, extra = {}) {
  return {
    id, position, managed: false, editable: true, hoist: false,
    colors: { primaryColor: 0x3498DB, secondaryColor: null, tertiaryColor: null },
    icon: null, unicodeEmoji: null, ...extra,
  };
}

test('themedChannelName_whenPlainName_shouldAddKindPrefix', () => {
  assert.equal(plan.themedChannelName('text', 'general', pack), '❄・general');
  assert.equal(plan.themedChannelName('voice', 'Hangout', pack), '🔔・Hangout');
  assert.equal(plan.themedChannelName('category', 'CHAT', pack), '🎄 CHAT');
});

test('themedChannelName_whenAlreadyPrefixed_shouldReturnNull', () => {
  assert.equal(plan.themedChannelName('text', '❄・general', pack), null);
});

test('themedChannelName_whenTooLong_shouldClipWithoutBreakingEmoji', () => {
  const long = 'x'.repeat(100);
  const out = plan.themedChannelName('text', long, pack);
  assert.equal(Array.from(out).length, plan.CHANNEL_NAME_MAX);
  assert.ok(out.startsWith('❄・'));
});

test('themedNickname_shouldPrefixAndClipTo32', () => {
  assert.equal(plan.themedNickname('VerifyBot', pack), '🎅 VerifyBot');
  assert.equal(plan.themedNickname('🎅 VerifyBot', pack), null);
  assert.equal(Array.from(plan.themedNickname('y'.repeat(40), pack)).length, plan.NICKNAME_MAX);
});

test('freeSlots_shouldUseTierLimit', () => {
  assert.equal(plan.freeSlots(plan.EMOJI_SLOTS, 0, 45), 5);
  assert.equal(plan.freeSlots(plan.EMOJI_SLOTS, 2, 45), 105);
  assert.equal(plan.freeSlots(plan.SOUNDBOARD_SLOTS, 0, 8), 0);
  assert.equal(plan.freeSlots(plan.EMOJI_SLOTS, 0, 60), 0);
});

test('planRoleChanges_whenNoBoosts_shouldCycleSolidColorsTopDown', () => {
  const changes = plan.planRoleChanges([role('a', 1), role('b', 3), role('c', 2), role('d', 4)], pack, NO_FEATURES);
  const byId = Object.fromEntries(changes.map(c => [c.roleId, c.after.colors.primaryColor]));
  assert.deepEqual(byId, { d: pack.colors.RED, b: pack.colors.GREEN, c: pack.colors.GOLD, a: pack.colors.RED });
  assert.ok(changes.every(c => c.after.colors.secondaryColor === null));
  assert.ok(changes.every(c => c.after.unicodeEmoji === undefined));
});

test('planRoleChanges_shouldSkipManagedUneditableAndUncoloredRoles', () => {
  const changes = plan.planRoleChanges([
    role('bot', 5, { managed: true }),
    role('above', 4, { editable: false }),
    role('plain', 3, { colors: { primaryColor: 0, secondaryColor: null, tertiaryColor: null } }),
    role('ok', 2),
  ], pack, NO_FEATURES);
  assert.deepEqual(changes.map(c => c.roleId), ['ok']);
});

test('planRoleChanges_shouldRecordOriginalColorsForRestore', () => {
  const [change] = plan.planRoleChanges([role('g', 1, { colors: { primaryColor: 1, secondaryColor: 2, tertiaryColor: null } })], pack, { enhancedColors: true, roleIcons: false });
  assert.deepEqual(change.before.colors, { primaryColor: 1, secondaryColor: 2, tertiaryColor: null });
});

test('planRoleChanges_whenEnhancedColors_shouldUseGradients', () => {
  const [change] = plan.planRoleChanges([role('a', 1)], pack, { enhancedColors: true, roleIcons: false });
  assert.deepEqual(change.after.colors, { primaryColor: pack.colors.RED, secondaryColor: pack.colors.GREEN, tertiaryColor: null });
});

test('planRoleChanges_whenRoleIcons_shouldIconOnlyHoistedRolesWithoutIcon', () => {
  const changes = plan.planRoleChanges([
    role('hoisted', 3, { hoist: true }),
    role('hasEmoji', 2, { hoist: true, unicodeEmoji: '🔥' }),
    role('hasImage', 1, { hoist: true, icon: 'abc' }),
    role('notHoisted', 0),
  ], pack, { enhancedColors: false, roleIcons: true });
  const iconed = changes.filter(c => c.after.unicodeEmoji).map(c => c.roleId);
  assert.deepEqual(iconed, ['hoisted']);
  assert.equal(changes.find(c => c.roleId === 'hoisted').before.unicodeEmoji, null);
});

test('planRoleRestore_whenStillThemed_shouldRestoreOriginal', () => {
  const [change] = plan.planRoleChanges([role('a', 1, { hoist: true })], pack, { enhancedColors: false, roleIcons: true });
  const { edit, keptByHand } = plan.planRoleRestore(change, { colors: change.after.colors, unicodeEmoji: change.after.unicodeEmoji, icon: null });
  assert.equal(keptByHand, false);
  assert.deepEqual(edit, { colors: { primaryColor: 0x3498DB, secondaryColor: null, tertiaryColor: null }, unicodeEmoji: null });
});

test('planRoleRestore_whenModChangedColor_shouldKeepTheirs', () => {
  const [change] = plan.planRoleChanges([role('a', 1)], pack, NO_FEATURES);
  const { edit, keptByHand } = plan.planRoleRestore(change, { colors: { primaryColor: 0x123456 }, unicodeEmoji: null, icon: null });
  assert.equal(edit, null);
  assert.equal(keptByHand, true);
});

test('planRoleRestore_whenModUploadedIconImage_shouldKeepIt', () => {
  const [change] = plan.planRoleChanges([role('a', 1, { hoist: true })], pack, { enhancedColors: false, roleIcons: true });
  const { edit } = plan.planRoleRestore(change, { colors: change.after.colors, unicodeEmoji: change.after.unicodeEmoji, icon: 'newhash' });
  assert.equal(edit.unicodeEmoji, undefined);
  assert.ok(edit.colors);
});

test('planRoleChanges_whenGradientRoleWithoutEnhancedColors_shouldLeaveItAlone', () => {
  const gradient = role('grad', 2, { colors: { primaryColor: 1, secondaryColor: 2, tertiaryColor: null } });
  const changes = plan.planRoleChanges([gradient, role('solid', 1)], pack, NO_FEATURES);
  assert.deepEqual(changes.map(c => c.roleId), ['solid']);
});

test('planRoleRestore_whenServerLostEnhancedColors_shouldRestoreMainColorAndFlagIt', () => {
  const change = {
    roleId: 'grad',
    before: { colors: { primaryColor: 0x111111, secondaryColor: 0x222222, tertiaryColor: null }, unicodeEmoji: null },
    after: { colors: { primaryColor: pack.colors.RED, secondaryColor: null, tertiaryColor: null } },
  };
  const current = { colors: change.after.colors, unicodeEmoji: null, icon: null };
  const lost = plan.planRoleRestore(change, current, { enhancedColors: false });
  assert.deepEqual(lost.edit.colors, { primaryColor: 0x111111, secondaryColor: null, tertiaryColor: null });
  assert.equal(lost.flattened, true);
  const kept = plan.planRoleRestore(change, current, { enhancedColors: true });
  assert.deepEqual(kept.edit.colors, change.before.colors);
  assert.equal(kept.flattened, false);
});

test('moveHat_shouldMoveByStepsAndClamp', () => {
  const p = { width: 0.5, x: 0.2, y: 0.1 };
  assert.equal(plan.moveHat(p, 'right').x, 0.23);
  assert.equal(plan.moveHat(p, 'up').y, 0.07);
  let far = p;
  for (let i = 0; i < 100; i++) far = plan.moveHat(far, 'left');
  assert.equal(far.x, plan.HAT_LIMITS.x[0]);
});

test('moveHat_bigger_shouldKeepTheHatCentred', () => {
  const p = { width: 0.5, x: 0.2, y: 0.1 };
  const b = plan.moveHat(p, 'bigger');
  assert.equal(b.width, 0.54);
  assert.ok(Math.abs((b.x + b.width / 2) - (p.x + p.width / 2)) < 0.001);
});

test('clampPlacement_shouldRejectJunk', () => {
  assert.deepEqual(plan.clampPlacement({ width: 'x', x: 5, y: -5 }), { width: 0.2, x: 0.9, y: -0.3 });
});
