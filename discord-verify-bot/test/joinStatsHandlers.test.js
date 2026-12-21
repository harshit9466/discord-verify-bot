process.env.ENCRYPTION_KEY ??= 'ab'.repeat(32);

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseInviteCode, cleanLabel } = require('../src/joinStats/joinStatsHandlers');

test('parseInviteCode accepts a bare code and every common link form', () => {
  for (const raw of ['aBc123', ' aBc123 ', 'discord.gg/aBc123', 'https://discord.gg/aBc123',
    'https://discord.com/invite/aBc123', 'https://discordapp.com/invite/aBc123/', 'http://discord.gg/aBc123']) {
    assert.equal(parseInviteCode(raw), 'aBc123', raw);
  }
  assert.equal(parseInviteCode('my-vanity'), 'my-vanity');
});

test('parseInviteCode rejects things that are not invites', () => {
  for (const raw of ['', '   ', null, undefined, 'a', 'https://example.com/abc123', 'two words', 'x'.repeat(41)]) {
    assert.equal(parseInviteCode(raw), null, String(raw));
  }
});

test('cleanLabel trims, flattens line breaks, strips backticks and caps the length', () => {
  assert.equal(cleanLabel('  Reddit r/x  '), 'Reddit r/x');
  assert.equal(cleanLabel('a`b\nc'), 'a b c');
  assert.equal(cleanLabel('x'.repeat(100)).length, 40);
  assert.equal(cleanLabel('``'), '');
  assert.equal(cleanLabel(null), '');
});
