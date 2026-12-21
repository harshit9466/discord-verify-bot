// ============================================================
// HOW FOUND CLASSIFIER — buckets the intro form's free-text "How did you find our server?" answer.
//
// Keyword rules, first match wins, so platform names beat the generic "friend" wording
// ("a friend sent me a reddit link" counts as Reddit). Anything that matches nothing lands in
// `other`; if that bucket grows large in /join-stats, add a rule here rather than guessing.
// ============================================================

const NO_ANSWER = 'none';

const RULES = [
  { code: 'reddit',    label: 'Reddit',              test: /\breddit\b|\br\/\w|\bsubreddit/i },
  { code: 'twitter',   label: 'Twitter / X',         test: /\btwitter\b|\btweets?\b|\bx\.com\b|(?:^|[^a-z0-9])x(?:[^a-z0-9]|$)/i },
  { code: 'tiktok',    label: 'TikTok',              test: /\btik\s?tok\b/i },
  { code: 'instagram', label: 'Instagram',           test: /\binsta(?:gram)?\b/i },
  { code: 'youtube',   label: 'YouTube',             test: /\byoutube\b|\byt\b/i },
  { code: 'telegram',  label: 'Telegram',            test: /\btelegram\b|\btg\b/i },
  { code: 'whatsapp',  label: 'WhatsApp',            test: /\bwhats\s?app\b/i },
  { code: 'listing',   label: 'Server listing', test: /\bdisboard\b|\btop\.?gg\b|\bdiscord\.?me\b|\bserver\s?lists?\b|\blisting\b|\bdiscover(?:y)?\b|\bexplore\b|\bbump/i },
  { code: 'search',    label: 'Google / search', test: /\bgoogle[ds]?\b|\bbing\b|\bduckduckgo\b|\bsearch(?:ed|ing)?\b|\bwebsite\b|\bblog\b|\binternet\b/i },
  { code: 'friend',    label: 'Friend / referral',   test: /\bfriends?\b|\bfrnd\b|\bbf\b|\bgf\b|\b(?:boy|girl)friend\b|\bwife\b|\bhusband\b|\bbrother\b|\bsister\b|\bcousin\b|\bcolleague\b|\bcoworker\b|\brefer(?:red|ral)?\b|\binvited\b|\bword of mouth\b|\bsomeone\b|\bsomebody\b|\brecommend/i },
  { code: 'discord',   label: 'Other Discord server', test: /\bdiscord\b|\b(?:another|other|different)\s+server\b|\bpromo\b|\badvert/i },
  { code: 'unsure',    label: "Doesn't remember",    test: /\bidk\b|\bdon'?t\s+remember\b|\bdo\s?n'?t\s+know\b|\bforgot\b|\bno\s+idea\b|\bnot\s+sure\b|\brandom(?:ly)?\b|^\s*(?:n\/?a|none|nothing|na|\?+|-+)\s*$/i },
];

const OTHER       = { code: 'other',       label: 'Other / unclear' };
const UNSPECIFIED = { code: 'unspecified', label: 'No answer given' };

const LABELS = new Map([
  ...RULES.map(rule => [rule.code, rule.label]),
  [OTHER.code, OTHER.label],
  [UNSPECIFIED.code, UNSPECIFIED.label],
  [NO_ANSWER, "Hasn't answered yet"],
]);

function classifyHowFound(text) {
  const clean = String(text ?? '').trim();
  if (clean.length === 0) return UNSPECIFIED.code;
  return RULES.find(rule => rule.test.test(clean))?.code ?? OTHER.code;
}

function howFoundLabel(code) {
  return LABELS.get(code ?? NO_ANSWER) ?? code;
}

module.exports = { classifyHowFound, howFoundLabel, NO_ANSWER };
