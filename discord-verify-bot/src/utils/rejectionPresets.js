// Standard rejection reasons. `code` is what gets stored (reason_code) so stats and filters stay
// consistent however a mod words the note; `text` is the member-facing wording and may be extended
// by the mod's own note. "other" has no wording of its own — the mod must write one.
const REJECTION_PRESETS = [
  { code: 'age',           label: 'Age unclear or not credible',        text: "Your age isn't clear or doesn't look credible. Please state your real age." },
  { code: 'short',         label: 'Introduction too short',             text: 'Your introduction is too short. Please tell us a bit more about yourself.' },
  { code: 'kinks',         label: 'Kinks written in the introduction',  text: 'Please remove kinks from your introduction and add them under Kinks & Limits instead.' },
  { code: 'goon',          label: 'Not a goon/porn server',             text: "This isn't a goon or porn server. If you're here to be part of the community, please tell us about yourself and what you hope to find here." },
  { code: 'incomplete',    label: 'Profile incomplete',                 text: 'Some required details are missing or unclear. Please fill in every section.' },
  { code: 'rules',         label: 'Rules not accepted or followed',     text: 'Please read and follow the server rules before verifying.' },
  { code: 'spam',          label: 'Spam, links or advertising',         text: "Links and advertising aren't allowed in your introduction." },
  { code: 'inappropriate', label: 'Inappropriate or offensive content', text: "Your submission contains content that isn't allowed here." },
  { code: 'other',         label: 'Other — write your own reason',      text: '' },
];

const BY_CODE = new Map(REJECTION_PRESETS.map(p => [p.code, p]));

function getPreset(code) {
  return BY_CODE.get(code) ?? null;
}

// The text the member sees and the log stores: preset wording first, the mod's note after it
function composeReason(code, note) {
  const preset = getPreset(code);
  return [preset?.text, note].filter(Boolean).join('\n');
}

module.exports = { REJECTION_PRESETS, getPreset, composeReason };
