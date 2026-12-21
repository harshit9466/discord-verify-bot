const test = require('node:test');
const assert = require('node:assert/strict');
const { classifyHowFound, howFoundLabel, NO_ANSWER } = require('../src/utils/howFoundClassifier');

const cases = [
  ['reddit',      ['Reddit', 'saw it on r/DesiDiscord', 'a subreddit post', 'REDDIT!!']],
  ['twitter',     ['Twitter', 'on X', 'x', 'found you on X.com', 'twitter/x', 'a tweet']],
  ['tiktok',      ['TikTok', 'tik tok video']],
  ['instagram',   ['Instagram', 'insta']],
  ['youtube',     ['YouTube', 'a yt video']],
  ['telegram',    ['Telegram group', 'tg']],
  ['whatsapp',    ['WhatsApp', 'whats app group']],
  ['listing',     ['Disboard', 'top.gg', 'a server list', 'discord discovery', 'explore tab']],
  ['search',      ['Google', 'googled it', 'searching online', 'a blog']],
  ['friend',      ['Friend', 'my friends told me', 'bf', 'word of mouth', 'someone invited me', 'referred by a colleague']],
  ['discord',     ['another server', 'from a discord server', 'Discord']],
  ['unsure',      ['idk', "don't remember", 'dont know', 'no idea', 'n/a', '-', 'random']],
  ['other',       ['by accident', 'a poster at the metro']],
  ['unspecified', ['', '   ', null, undefined]],
];

for (const [code, samples] of cases) {
  test(`classifies as ${code}`, () => {
    for (const sample of samples) {
      assert.equal(classifyHowFound(sample), code, `"${sample}" should be ${code}`);
    }
  });
}

test('platform names beat the generic friend wording', () => {
  assert.equal(classifyHowFound('a friend sent me a reddit link'), 'reddit');
});

test('"x" only matches as a whole word', () => {
  assert.notEqual(classifyHowFound('my ex told me'), 'twitter');
  assert.notEqual(classifyHowFound('relaxed vibes'), 'twitter');
});

test('labels exist for every category including the unanswered bucket', () => {
  for (const [code] of cases) assert.ok(howFoundLabel(code), `label for ${code}`);
  assert.equal(howFoundLabel(NO_ANSWER), "Hasn't answered yet");
  assert.equal(howFoundLabel(null), "Hasn't answered yet");
});
