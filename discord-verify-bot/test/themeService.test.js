// Round trip of the theme service against an in-memory fake guild and repository:
// turn on, a mod edits one thing by hand, turn off, and everything else is back exactly.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { PNG } = require('pngjs');
const { ChannelType, PermissionFlagsBits } = require('discord.js');

// ---- Stub the logger and the repository before the service loads them ----
function stubModule(relPath, exports) {
  const file = require.resolve(path.join('..', 'src', relPath));
  require.cache[file] = { id: file, filename: file, loaded: true, exports };
}
stubModule('utils/logger', { info() {}, warn() {}, error() {}, debug() {} });

const db = { themes: new Map(), blobs: new Map() };
stubModule('db/themeRepository', {
  async getTheme(g) { return db.themes.get(g) ? structuredClone(db.themes.get(g)) : null; },
  async getAllThemes() { return [...db.themes.entries()].map(([guild_id, r]) => ({ guild_id, ...r })); },
  async saveTheme(g, { theme, status, snapshot, changedBy, changedByTag, lastResult }) {
    const prev = db.themes.get(g) ?? {};
    db.themes.set(g, { ...prev, theme, status, snapshot: structuredClone(snapshot ?? {}), changed_by: changedBy ?? prev.changed_by, changed_by_tag: changedByTag ?? prev.changed_by_tag, changed_at: new Date(), last_result: lastResult ?? prev.last_result });
  },
  async saveSnapshot(g, snapshot) { db.themes.get(g).snapshot = structuredClone(snapshot); },
  async setStatus(g, status) { db.themes.get(g).status = status; },
  async setHatStyle(g, style, { theme, placement = null }) {
    const prev = db.themes.get(g) ?? { theme, status: 'OFF', snapshot: {} };
    db.themes.set(g, { ...prev, hat_style: style, hat_placement: placement });
  },
  async setSkippedParts(g, parts, { theme }) {
    const prev = db.themes.get(g) ?? { theme, status: 'OFF', snapshot: {} };
    db.themes.set(g, { ...prev, skipped_parts: [...parts] });
  },
  async saveBlob(g, key, mime, data) { db.blobs.set(`${g}:${key}`, { mime, data }); },
  async getBlob(g, key) { return db.blobs.get(`${g}:${key}`) ?? null; },
  async deleteBlob(g, key) { db.blobs.delete(`${g}:${key}`); },
});

const service = require('../src/theme/themeService');
const themeState = require('../src/theme/themeState');

// ---- A tiny fake of the discord.js surface the service uses ----
class FakeCollection extends Map {
  filter(fn) { return new FakeCollection([...this].filter(([, v]) => fn(v))); }
  map(fn) { return [...this.values()].map(fn); }
  some(fn) { return [...this.values()].some(fn); }
}

const PNG_BYTES = (() => {
  const png = new PNG({ width: 64, height: 64 });
  png.data.fill(200);
  return PNG.sync.write(png);
})();

let hashSeq = 0;
const newHash = () => `hash${++hashSeq}`;

function makeGuild() {
  const guild = {
    id: 'g1',
    features: ['BANNER', 'ROLE_ICONS'],
    premiumTier: 2,
    icon: 'icon0',
    banner: null,
    iconURL: () => 'https://cdn.example/icon.png',
    bannerURL: () => 'https://cdn.example/banner.png',
    async setIcon(buf) { guild.icon = buf ? newHash() : null; guild.iconRestoredFromBlob = Boolean(buf); return guild; },
    async setBanner(buf) { guild.banner = buf ? newHash() : null; return guild; },
    async fetch() { return guild; },
    client: { user: { id: 'bot' } },
    auditEntries: [],
    async fetchAuditLogs() { return { entries: new FakeCollection(guild.auditEntries.map((e, i) => [String(i), e])) }; },
  };

  const perms = new Set([PermissionFlagsBits.ManageGuild, PermissionFlagsBits.ManageRoles, PermissionFlagsBits.ManageChannels,
    PermissionFlagsBits.CreateGuildExpressions, PermissionFlagsBits.ChangeNickname]);
  const me = {
    nickname: null,
    avatar: null,
    user: { displayName: 'VerifyBot', displayAvatarURL: () => 'https://cdn.example/bot.png' },
    avatarURL: () => 'https://cdn.example/botguild.png',
    permissions: { has: f => perms.has(f) },
    async setNickname(n) { me.nickname = n; return me; },
  };
  guild.members = {
    me,
    async fetchMe() { return me; },
    async editMe({ avatar }) { me.avatar = avatar ? newHash() : null; return me; },
  };

  const roleList = [
    { id: 'g1', position: 0, colors: { primaryColor: 0 } }, // @everyone
    { id: 'admin', position: 5, hoist: true, colors: { primaryColor: 0xAA0000, secondaryColor: null, tertiaryColor: null } },
    { id: 'member', position: 3, hoist: false, colors: { primaryColor: 0x00AA00, secondaryColor: null, tertiaryColor: null } },
    { id: 'plain', position: 2, hoist: true, colors: { primaryColor: 0, secondaryColor: null, tertiaryColor: null } },
    { id: 'carl', position: 6, managed: true, colors: { primaryColor: 0x123456, secondaryColor: null, tertiaryColor: null } },
  ].map(r => ({ managed: false, hoist: false, icon: null, unicodeEmoji: null, editable: !r.managed, ...r }));
  guild.roles = {
    cache: new FakeCollection(roleList.map(r => [r.id, r])),
    async fetch() {},
    async edit(id, { colors, unicodeEmoji }) {
      const r = guild.roles.cache.get(id);
      if (colors) r.colors = { ...colors };
      if (unicodeEmoji !== undefined) r.unicodeEmoji = unicodeEmoji;
      return r;
    },
  };

  guild.emojis = {
    cache: new FakeCollection([['e1', { id: 'e1', name: 'pog', animated: false, managed: false }]]),
    async fetch() {},
    async create({ name }) { const e = { id: `new-${name}`, name, animated: false, managed: false }; guild.emojis.cache.set(e.id, e); return e; },
    async delete(id) { guild.emojis.cache.delete(id); },
  };

  guild.soundboardSounds = {
    cache: new FakeCollection(),
    async fetch() { return guild.soundboardSounds.cache; },
    async create({ name }) { const s = { soundId: 's-new', name }; guild.soundboardSounds.cache.set(s.soundId, s); return s; },
    async delete(id) { guild.soundboardSounds.cache.delete(id); },
  };

  const channel = (id, type, name, rawPosition, manageable = true) => ({
    id, type, name, rawPosition, manageable,
    async setName(n) { this.name = n; return this; },
  });
  guild.channels = {
    cache: new FakeCollection([
      channel('cat', ChannelType.GuildCategory, 'CHAT', 0),
      channel('gen', ChannelType.GuildText, 'general', 1),
      channel('vc', ChannelType.GuildVoice, 'Hangout', 2),
      channel('secret', ChannelType.GuildText, 'mod-only', 3, false),
    ].map(c => [c.id, c])),
    async fetch() {},
  };
  return guild;
}

global.fetch = async () => ({ ok: true, arrayBuffer: async () => PNG_BYTES });
const actor = { id: 'mod1', tag: 'mod#0001' };

test('turnOn then turnOff restores the server exactly, keeping a hand edit', { timeout: 60_000 }, async () => {
  const guild = makeGuild();
  const before = {
    roles: Object.fromEntries(guild.roles.cache.map(r => [r.id, { colors: { ...r.colors }, unicodeEmoji: r.unicodeEmoji }])),
    channels: Object.fromEntries(guild.channels.cache.map(c => [c.id, c.name])),
    emoji: [...guild.emojis.cache.keys()],
  };

  const on = await service.turnOn(guild, { actor });
  assert.equal(themeState.get('g1').status, 'ON');
  assert.ok(on.results.every(r => r.status !== 'failed'), JSON.stringify(on.results));

  assert.notEqual(guild.icon, 'icon0');
  assert.ok(guild.banner, 'festive default banner set');
  assert.equal(guild.members.me.nickname, '🎅 VerifyBot');
  assert.ok(guild.members.me.avatar);
  assert.equal(guild.roles.cache.get('admin').colors.primaryColor, 0xC0392B);
  assert.equal(guild.roles.cache.get('admin').unicodeEmoji, '🎅');
  assert.equal(guild.roles.cache.get('plain').colors.primaryColor, 0, 'uncolored role stays uncolored');
  assert.equal(guild.roles.cache.get('carl').colors.primaryColor, 0x123456, 'managed role untouched');
  assert.equal(guild.channels.cache.get('gen').name, '❄・general');
  assert.equal(guild.channels.cache.get('cat').name, '🎄 CHAT');
  assert.equal(guild.channels.cache.get('vc').name, '🔔・Hangout');
  assert.equal(guild.channels.cache.get('secret').name, 'mod-only');
  assert.equal(guild.emojis.cache.size, 1 + 8);
  assert.equal(guild.soundboardSounds.cache.size, 1);

  await assert.rejects(service.turnOn(guild, { actor }), service.ThemeError);

  // A mod renames one channel by hand while the theme is on
  guild.channels.cache.get('vc').name = 'Movie Night';

  const off = await service.turnOff(guild, { actor });
  assert.equal(off.complete, true, JSON.stringify(off.results));
  assert.equal(themeState.get('g1').status, 'OFF');

  assert.ok(guild.iconRestoredFromBlob, 'original icon bytes uploaded back');
  assert.equal(guild.banner, null, 'server had no banner, so none is left');
  assert.equal(guild.members.me.nickname, null);
  assert.equal(guild.members.me.avatar, null);
  for (const r of guild.roles.cache.values()) {
    assert.deepEqual({ colors: { ...r.colors }, unicodeEmoji: r.unicodeEmoji }, before.roles[r.id], `role ${r.id}`);
  }
  assert.equal(guild.channels.cache.get('gen').name, before.channels.gen);
  assert.equal(guild.channels.cache.get('cat').name, before.channels.cat);
  assert.equal(guild.channels.cache.get('vc').name, 'Movie Night', 'hand edit kept');
  assert.deepEqual([...guild.emojis.cache.keys()], before.emoji);
  assert.equal(guild.soundboardSounds.cache.size, 0);
  assert.equal(db.blobs.size, 0, 'saved originals cleaned up');
});

test('turnOff when a restore fails keeps the theme ON and retries only what is left', { timeout: 60_000 }, async () => {
  db.themes.clear();
  themeState.set('g1', { status: 'OFF' });
  const guild = makeGuild();
  await service.turnOn(guild, { actor });

  const realDelete = guild.emojis.delete;
  guild.emojis.delete = async id => { if (id === 'new-xmas_bell') throw Object.assign(new Error('boom'), { code: 500 }); return realDelete(id); };
  const first = await service.turnOff(guild, { actor });
  assert.equal(first.complete, false);
  assert.equal(themeState.get('g1').status, 'ON');
  assert.equal(guild.channels.cache.get('gen').name, 'general', 'other parts were restored');
  assert.deepEqual(db.themes.get('g1').snapshot.emojis.map(e => e.id), ['new-xmas_bell']);

  guild.emojis.delete = realDelete;
  const second = await service.turnOff(guild, { actor });
  assert.equal(second.complete, true);
  assert.ok(!guild.emojis.cache.has('new-xmas_bell'));
});

test('loadAll marks an interrupted run as ON so it can be turned off', async () => {
  db.themes.set('g2', { theme: 'christmas', status: 'APPLYING', snapshot: {} });
  await service.loadAll();
  assert.equal(themeState.get('g2').status, 'ON');
  assert.equal(db.themes.get('g2').status, 'ON');
});

test('undoing role colors alone puts roles back, keeps the rest themed, and later turn-ons skip roles', { timeout: 60_000 }, async () => {
  db.themes.clear();
  themeState.set('g1', { status: 'OFF' });
  const guild = makeGuild();
  const originalRoles = Object.fromEntries(guild.roles.cache.map(r => [r.id, { colors: { ...r.colors }, unicodeEmoji: r.unicodeEmoji }]));
  await service.turnOn(guild, { actor });

  const undo = await service.setPartEnabled(guild, 'roles', false, { actor });
  assert.equal(undo.themeOn, true);
  assert.equal(undo.result.status, 'done', undo.result.detail);
  for (const r of guild.roles.cache.values()) {
    assert.deepEqual({ colors: { ...r.colors }, unicodeEmoji: r.unicodeEmoji }, originalRoles[r.id], `role ${r.id}`);
  }
  assert.equal(guild.channels.cache.get('gen').name, '❄・general', 'rest of the theme stays on');
  assert.equal(themeState.get('g1').status, 'ON');
  assert.deepEqual(db.themes.get('g1').skipped_parts, ['roles']);

  await service.turnOff(guild, { actor });
  assert.equal(guild.channels.cache.get('gen').name, 'general');

  const again = await service.turnOn(guild, { actor });
  assert.equal(again.results.find(r => r.part === 'roles').status, 'skipped');
  assert.equal(guild.roles.cache.get('admin').colors.primaryColor, 0xAA0000, 'roles stay untouched on the next turn-on');

  await service.setPartEnabled(guild, 'roles', true, { actor });
  assert.equal(guild.roles.cache.get('admin').colors.primaryColor, 0xC0392B, 'bringing it back recolors');
  assert.deepEqual(db.themes.get('g1').skipped_parts, []);

  await service.turnOff(guild, { actor });
  assert.equal(guild.roles.cache.get('admin').colors.primaryColor, 0xAA0000);
});

test('setPartEnabled refuses parts that cannot be switched on their own', async () => {
  await assert.rejects(service.setPartEnabled(makeGuild(), 'icon', false, { actor }), service.ThemeError);
});

test('undo on a server without gradient colors restores the main color of a gradient role saved by an older version', { timeout: 60_000 }, async () => {
  db.themes.clear();
  themeState.set('g1', { status: 'OFF' });
  const guild = makeGuild();
  // Like Discord: extra colors are refused without ENHANCED_ROLE_COLORS
  const realEdit = guild.roles.edit;
  guild.roles.edit = async (id, opts) => {
    if (opts.colors && (opts.colors.secondaryColor || opts.colors.tertiaryColor) && !guild.features.includes('ENHANCED_ROLE_COLORS')) {
      throw Object.assign(new Error('Missing guild feature'), { code: 50101 });
    }
    return realEdit(id, opts);
  };
  await service.turnOn(guild, { actor });
  // The snapshot an older version wrote for a role that once had a gradient
  const snap = db.themes.get('g1').snapshot;
  snap.roles.find(c => c.roleId === 'member').before.colors = { primaryColor: 0x00AA00, secondaryColor: 0x0000AA, tertiaryColor: null };

  const undo = await service.setPartEnabled(guild, 'roles', false, { actor });
  assert.equal(undo.result.status, 'done', undo.result.detail);
  assert.match(undo.result.detail, /1 had a gradient color/);
  assert.equal(guild.roles.cache.get('member').colors.primaryColor, 0x00AA00);
  assert.equal(db.themes.get('g1').snapshot.roles.length, 0, 'nothing left to retry');
});

test('setHatStyle redraws the hat on the icon and bot avatar, leaves a hand-changed icon alone, and is remembered', { timeout: 60_000 }, async () => {
  db.themes.clear();
  db.blobs.clear();
  themeState.set('g1', { status: 'OFF' });
  const guild = makeGuild();
  await service.turnOn(guild, { actor });
  const themedIcon = guild.icon;
  const themedAvatar = guild.members.me.avatar;

  const first = await service.setHatStyle(guild, 'straight', { actor });
  assert.deepEqual(first.results.map(r => r.status), ['done', 'done']);
  assert.notEqual(guild.icon, themedIcon);
  assert.notEqual(guild.members.me.avatar, themedAvatar);
  assert.equal(db.themes.get('g1').snapshot.icon.themedHash, guild.icon, 'turn-off still recognises the new icon');

  guild.icon = 'set-by-a-mod';
  const second = await service.setHatStyle(guild, 'left', { actor });
  assert.equal(second.results[0].status, 'skipped');
  assert.equal(guild.icon, 'set-by-a-mod');

  await service.turnOff(guild, { actor });
  assert.equal(db.blobs.size, 0, 'hat bases cleaned up too');
  const offPick = await service.setHatStyle(guild, 'right', { actor });
  assert.equal(offPick.themeOn, false, 'with the theme off it only saves the pick');
  assert.equal(db.themes.get('g1').hat_style, 'right');
  await assert.rejects(service.setHatStyle(guild, 'sideways', { actor }), service.ThemeError);
});

test('a failed avatar change still saves the new icon, so the hat and Turn off keep working', { timeout: 60_000 }, async () => {
  db.themes.clear();
  db.blobs.clear();
  themeState.set('g1', { status: 'OFF' });
  const guild = makeGuild();
  await service.turnOn(guild, { actor });
  guild.members.editMe = async () => {
    throw Object.assign(new Error('Invalid Form Body\navatar[AVATAR_RATE_LIMIT]: You are changing your avatar too fast.'), { code: 50035 });
  };
  const out = await service.setHatStyle(guild, 'left', { actor });
  assert.deepEqual(out.results.map(r => r.status), ['done', 'failed']);
  assert.match(out.results[1].detail, /about 10 minutes/);
  assert.equal(db.themes.get('g1').snapshot.icon.themedHash, guild.icon, 'new icon hash saved before the avatar failed');

  await service.turnOff(guild, { actor });
  assert.ok(guild.iconRestoredFromBlob, 'Turn off still puts the original icon back');
});

test('an icon the bot changed but never recorded is recognised from the audit log', { timeout: 60_000 }, async () => {
  db.themes.clear();
  db.blobs.clear();
  themeState.set('g1', { status: 'OFF' });
  const guild = makeGuild();
  await service.turnOn(guild, { actor });
  // Like the Dec 21 run: the icon changed, then the hash was never saved
  guild.icon = 'unrecorded-hash';
  guild.auditEntries = [{ executorId: 'bot', changes: [{ key: 'icon_hash', old: 'x', new: 'unrecorded-hash' }] }];
  const out = await service.adjustHat(guild, { actor, placement: { width: 0.7, x: 0.15, y: 0.05 } });
  assert.equal(out.results[0].status, 'done');
  assert.equal(out.results.length, 1, 'adjusting touches the icon only');
  assert.deepEqual(db.themes.get('g1').hat_placement, { width: 0.7, x: 0.15, y: 0.05 });

  // A change by someone else is left alone
  guild.icon = 'mod-upload';
  guild.auditEntries = [{ executorId: 'someMod', changes: [{ key: 'icon_hash', old: 'x', new: 'mod-upload' }] }];
  const again = await service.adjustHat(guild, { actor, placement: { width: 0.7, x: 0.15, y: 0.05 } });
  assert.equal(again.results[0].status, 'skipped');
  assert.equal(guild.icon, 'mod-upload');
});

test('hatPreview draws on the saved icon without touching Discord', async () => {
  const png = await service.hatPreview('g1', 'straight', { width: 0.6, x: 0.2, y: 0.1 });
  assert.ok(Buffer.isBuffer(png) && png.length > 0);
});
