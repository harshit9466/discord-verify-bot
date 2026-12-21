const test = require('node:test');
const assert = require('node:assert/strict');
const tracker = require('../src/utils/inviteTracker');

const { SOURCE } = tracker;

const invite = (code, uses, extra = {}) => ({
  code, uses, maxUses: 0, inviterId: 'u1', inviter: { tag: 'mod#0' }, channelId: 'c1', ...extra,
});

// `snapshots` is a queue of invite lists; each fetch returns the next one and the last one repeats
function makeGuild({ snapshots, vanityURLCode = null, vanityUses = [] } = {}) {
  const guild = {
    id: 'g1',
    vanityURLCode,
    canManage: true,
    fetches: 0,
    members: { me: { permissions: { has: () => guild.canManage } } },
    invites: {
      fetch: async () => {
        guild.fetches++;
        const next = snapshots.length > 1 ? snapshots.shift() : snapshots[0];
        return new Map(next.map(i => [i.code, i]));
      },
    },
    fetchVanityData: async () => ({ code: 'vanity', uses: vanityUses.length > 1 ? vanityUses.shift() : vanityUses[0] }),
  };
  return guild;
}

test.beforeEach(() => tracker.resetForTests());

test('attributes a join to the invite whose use count went up', async () => {
  const guild = makeGuild({ snapshots: [[invite('abc', 4), invite('xyz', 1)], [invite('abc', 5), invite('xyz', 1)]] });
  await tracker.prime(guild);

  const source = await tracker.resolveJoin(guild);
  assert.equal(source.type, SOURCE.INVITE);
  assert.equal(source.code, 'abc');
  assert.equal(source.inviterTag, 'mod#0');
  assert.equal(source.channelId, 'c1');
});

test('reports unknown when no counter moved', async () => {
  const guild = makeGuild({ snapshots: [[invite('abc', 4)]] });
  await tracker.prime(guild);
  assert.equal((await tracker.resolveJoin(guild)).type, SOURCE.UNKNOWN);
});

test('first join after a cold start has nothing to compare against, the next one works', async () => {
  const guild = makeGuild({ snapshots: [[invite('abc', 1)], [invite('abc', 2)]] });
  assert.equal((await tracker.resolveJoin(guild)).type, SOURCE.UNKNOWN);
  assert.equal((await tracker.resolveJoin(guild)).code, 'abc');
});

test('a burst through one invite is credited to every queued join, with one fetch', async () => {
  const guild = makeGuild({ snapshots: [[invite('abc', 0)], [invite('abc', 3)]] });
  await tracker.prime(guild);
  const fetchesAfterPrime = guild.fetches;

  const results = await Promise.all([1, 2, 3].map(() => tracker.resolveJoin(guild)));
  assert.deepEqual(results.map(r => r.code), ['abc', 'abc', 'abc']);
  assert.equal(guild.fetches - fetchesAfterPrime, 1);
});

test('different invites moving together are ambiguous for every join in the burst', async () => {
  const guild = makeGuild({ snapshots: [[invite('a', 0), invite('b', 0)], [invite('a', 1), invite('b', 1)]] });
  await tracker.prime(guild);

  const results = await Promise.all([tracker.resolveJoin(guild), tracker.resolveJoin(guild)]);
  assert.deepEqual(results.map(r => r.type), [SOURCE.AMBIGUOUS, SOURCE.AMBIGUOUS]);
});

test('unused credits expire so they cannot mislabel a later join', async (t) => {
  const guild = makeGuild({ snapshots: [[invite('abc', 0)], [invite('abc', 2)], [invite('abc', 2)]] });
  await tracker.prime(guild);

  assert.equal((await tracker.resolveJoin(guild)).code, 'abc');   // leaves one credit behind
  const now = Date.now();
  t.mock.method(Date, 'now', () => now + tracker.CREDIT_TTL_MS + 1);
  assert.equal((await tracker.resolveJoin(guild)).type, SOURCE.UNKNOWN);
});

test('an invite created while the bot is running is tracked from its first use', async () => {
  const guild = makeGuild({ snapshots: [[invite('old', 5)], [invite('old', 5), invite('fresh', 1)]] });
  await tracker.prime(guild);
  tracker.onInviteCreate({ guild: { id: 'g1' }, ...invite('fresh', 0) });

  assert.equal((await tracker.resolveJoin(guild)).code, 'fresh');
});

test('a single-use invite that Discord deleted after its last use is still found', async () => {
  const guild = makeGuild({ snapshots: [[invite('once', 0, { maxUses: 1 }), invite('other', 3)], [invite('other', 3)]] });
  await tracker.prime(guild);
  tracker.onInviteDelete({ guild: { id: 'g1' }, code: 'once' });

  assert.equal((await tracker.resolveJoin(guild)).code, 'once');
});

test('an invite deleted by a mod is not blamed unless it was one use from its limit', async () => {
  const guild = makeGuild({ snapshots: [[invite('gone', 0, { maxUses: 5 })], []] });
  await tracker.prime(guild);
  tracker.onInviteDelete({ guild: { id: 'g1' }, code: 'gone' });

  assert.equal((await tracker.resolveJoin(guild)).type, SOURCE.UNKNOWN);
});

test('a vanity URL join is attributed to the vanity link', async () => {
  const guild = makeGuild({ snapshots: [[invite('abc', 1)]], vanityURLCode: 'vanity', vanityUses: [10, 11] });
  await tracker.prime(guild);

  const source = await tracker.resolveJoin(guild);
  assert.equal(source.type, SOURCE.VANITY);
  assert.equal(source.code, 'vanity');
});

test('without Manage Server tracking is off, says why, and joins are unknown', async () => {
  const guild = makeGuild({ snapshots: [[invite('abc', 1)]] });
  guild.canManage = false;

  assert.equal(await tracker.prime(guild), false);
  assert.deepEqual(tracker.getStatus('g1'), { active: false, reason: 'missing_permission', since: null });
  assert.equal((await tracker.resolveJoin(guild)).type, SOURCE.UNKNOWN);
  assert.equal(guild.fetches, 0);
});

test('tracking recovers by itself once the permission is granted', async () => {
  const guild = makeGuild({ snapshots: [[invite('abc', 1)], [invite('abc', 2)]] });
  guild.canManage = false;
  await tracker.resolveJoin(guild);

  guild.canManage = true;
  await tracker.resolveJoin(guild);                       // primes (nothing to compare with yet)
  assert.equal(tracker.getStatus('g1').active, true);
  assert.equal((await tracker.resolveJoin(guild)).code, 'abc');
});

test('a Discord API failure is reported as an error, not thrown', async () => {
  const guild = makeGuild({ snapshots: [[]] });
  guild.invites.fetch = async () => { throw Object.assign(new Error('boom'), { code: 500 }); };

  assert.equal((await tracker.resolveJoin(guild)).type, SOURCE.UNKNOWN);
  assert.equal(tracker.getStatus('g1').reason, 'error');
});

test('listInvites hides deleted invites and sorts by uses', async () => {
  const guild = makeGuild({ snapshots: [[invite('a', 1), invite('b', 9), invite('c', 4)]] });
  await tracker.prime(guild);
  tracker.onInviteDelete({ guild: { id: 'g1' }, code: 'c' });

  assert.deepEqual(tracker.listInvites('g1').map(i => i.code), ['b', 'a']);
});
