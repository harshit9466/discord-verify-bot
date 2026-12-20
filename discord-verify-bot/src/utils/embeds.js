// ============================================================
// EMBEDS — Discord ke fancy colored boxes banata hai
//
// Discord mein jab bhi ek formatted box message aata hai
// usse "Embed" kehte hain. EmbedBuilder use karke yeh bante hain.
//
// Saare embeds yahan centralize hain taaki consistent look rahe
// aur future mein ek jagah se change ho sake.
// ============================================================

const { EmbedBuilder } = require('discord.js');
const { getPreset } = require('./rejectionPresets');
const { getReminderStopDays, areReminderButtonsEnabled } = require('./reminderWindow');
const themeState  = require('../theme/themeState');
const THEME_PACKS = require('../theme/packs');

// ---- Color constants (hex codes) ----
const COLORS = {
  BLURPLE:  0x5865F2, // Discord blue-purple
  GREEN:    0x57F287, // Success
  YELLOW:   0xFEE75C, // Pending/warning
  RED:      0xED4245, // Error/danger
  CYAN:     0x00B0F4, // Auto-verify / info
  PINK:     0xEB459E, // Content preference
  ORANGE:   0xE67E22, // Resubmission after a rejection
  DARK_RED: 0x992D22, // Repeat rejections
};

// While a seasonal theme is on, neutral embeds take the theme color and a festive footer.
// Only applied to embeds whose color carries no meaning (welcome, verify panel, public
// intro, mod panel); approved/rejected/pending colors never change.
function withFestiveLook(embed, guildId) {
  if (!guildId || !themeState.isFestive(guildId)) return embed;
  const pack = THEME_PACKS[themeState.get(guildId).theme];
  if (!pack) return embed;
  const footer = embed.data.footer;
  embed
    .setColor(pack.embedColor)
    .setFooter({
      text: footer?.text ? pack.embedFooterPrefix + footer.text : pack.embedFooterPrefix.replace(/ • $/, ''),
      iconURL: footer?.icon_url,
    });
  return embed;
}

// Discord rejects a message once the text of all its embeds exceeds 6000 characters combined
const EMBED_TEXT_BUDGET = 5800;
const FIELD_MAX         = 1024;

const DIFF_FIELDS = [
  { key: 'displayName', label: 'Name' },
  { key: 'age',         label: 'Age' },
  { key: 'location',    label: 'Location' },
  { key: 'howFound',    label: 'How Found' },
  { key: 'aboutYou',    label: 'Introduction' },
  { key: 'kinks',       label: 'Kinks' },
  { key: 'hardLimits',  label: 'Hard Limits' },
];

const PREF_LABELS = { SFW: '🌞 SFW Only', NSFW: '🌗 SFW + NSFW', NSFW_ONLY: '🔞 NSFW Only' };

function clip(text, max) {
  const s = String(text ?? '');
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

function embedTextLength(embed) {
  const d = embed.data;
  return (d.title?.length ?? 0)
    + (d.description?.length ?? 0)
    + (d.footer?.text?.length ?? 0)
    + (d.author?.name?.length ?? 0)
    + (d.fields ?? []).reduce((sum, f) => sum + f.name.length + f.value.length, 0);
}

// Adds a field trimmed to whatever room is left, or skips it when there is none — optional
// context must never push the whole embed over Discord's limit and lose the mod queue card.
function addFieldWithinBudget(embed, name, value, index) {
  const room = EMBED_TEXT_BUDGET - embedTextLength(embed) - name.length;
  if (room < 40) return false;
  const field = { name, value: clip(value, Math.min(FIELD_MAX, room)) };
  if (index === undefined) embed.addFields(field);
  else embed.spliceFields(index, 0, field);
  return true;
}

// Lines for the queue card's risk field, or null when nothing is worth flagging.
// `crossRejected`: [{ name, count }] — rejections in the operator's other servers.
function buildRiskLines(risk, crossRejected = []) {
  const lines = [];
  if (risk?.rejoins > 0) lines.push(`↩️ Rejoined **${risk.rejoins}** time${risk.rejoins > 1 ? 's' : ''}`);
  if (risk?.kicks > 0)   lines.push(`🚪 Auto-kicked **${risk.kicks}**× for not verifying in time`);
  if (risk?.usernames?.length > 1) {
    lines.push(`🏷️ **${risk.usernames.length}** names seen at join: ${risk.usernames.slice(-4).map(n => `\`${n}\``).join(', ')}`);
  }
  if (crossRejected.length > 0) {
    lines.push(`🌐 Rejected in: ${crossRejected.map(c => `${c.name} (${c.count}×)`).join(', ')}`);
  }
  return lines.length > 0 ? lines.join('\n') : null;
}

function buildRoleLines(selectedRoles, config) {
  return (config?.roleCategories ?? []).map((cat, i) => {
    const ids = selectedRoles?.[i] || [];
    const labels = ids.map(id => {
      const r = cat.roles.find(role => role.id === id);
      return r ? `${r.emoji || ''} ${r.label}` : id;
    });
    return `**${cat.name}:** ${labels.join(', ') || '_None_'}`;
  }).join('\n');
}

/**
 * Field-by-field diff between two submissions ({ intro, selectedRoles, contentPreference }).
 * Returns display lines; empty array means nothing changed.
 */
function diffSubmissions(prev, curr, config) {
  const prevIntro = prev?.intro ?? {};
  const currIntro = curr?.intro ?? {};
  const trunc = (val, n = 60) => {
    if (!val) return null;
    const s = String(val);
    return s.length > n ? s.slice(0, n) + '…' : s;
  };

  const changes = DIFF_FIELDS
    .filter(f => (prevIntro[f.key] ?? null) !== (currIntro[f.key] ?? null))
    .map(f => {
      const oldVal = trunc(prevIntro[f.key]) ?? '_empty_';
      const newVal = trunc(currIntro[f.key]) ?? '_empty_';
      return `**${f.label}:** ~~${oldVal}~~ → **${newVal}**`;
    });

  if (prev?.contentPreference && curr?.contentPreference && prev.contentPreference !== curr.contentPreference) {
    const label = pref => PREF_LABELS[pref] ?? pref;
    changes.push(`**Content:** ~~${label(prev.contentPreference)}~~ → **${label(curr.contentPreference)}**`);
  }

  if (prev?.selectedRoles) {
    const prevIds = new Set(Object.values(prev.selectedRoles).flat());
    const newIds  = new Set(Object.values(curr?.selectedRoles ?? {}).flat());
    const added   = [...newIds].filter(id => !prevIds.has(id));
    const removed = [...prevIds].filter(id => !newIds.has(id));

    if (added.length > 0 || removed.length > 0) {
      const allRoles = config?.roleCategories?.flatMap(c => c.roles) ?? [];
      const nameOf   = id => allRoles.find(r => r.id === id)?.label ?? `<@&${id}>`;
      const parts    = [];
      if (removed.length > 0) parts.push(`~~${removed.map(nameOf).join(', ')}~~`);
      if (added.length > 0)   parts.push(`**${added.map(nameOf).join(', ')}**`);
      changes.push(`**Roles:** ${parts.join(' → ')}`);
    }
  }

  return changes;
}

function rejectionUnix(rejection) {
  return Math.floor(rejection.rejectedAt.getTime() / 1000);
}

function rejectedByLabel(rejection) {
  if (!rejection.rejectedBy) return '_unknown_';
  return `<@${rejection.rejectedBy}>${rejection.rejectedByTag ? `\n${rejection.rejectedByTag}` : ''}`;
}

function archiveMarker(rejection) {
  if (rejection.submission) return '📦';
  return rejection.purgedAt ? '🗑️' : '❔';
}

// "other" has no label of its own — the mod's text is the whole reason
function reasonWithPreset(rejection) {
  const preset = rejection.reasonCode && rejection.reasonCode !== 'other' ? getPreset(rejection.reasonCode) : null;
  return preset ? `**${preset.label}**\n${rejection.reason}` : rejection.reason;
}

function describeLastRejection(rejection) {
  const by = rejection.rejectedBy ? ` · by <@${rejection.rejectedBy}>` : '';
  return `**#${rejection.rejectionNo}** · <t:${rejectionUnix(rejection)}:R>${by}\n**Reason:** ${clip(rejection.reason, 350)}`;
}

function describeRejectionList(rejections, max = 6) {
  const shown = rejections.slice(-max).reverse();
  const lines = shown.map(r => {
    const by = r.rejectedBy ? ` · <@${r.rejectedBy}>` : '';
    return `**#${r.rejectionNo}** · <t:${rejectionUnix(r)}:d>${by} — ${clip(r.reason, 90)}`;
  });
  if (rejections.length > max) lines.push(`_…and ${rejections.length - max} older_`);
  return lines.join('\n');
}

/**
 * Welcome embed — pehla message jo new member ko milta hai
 */
function buildWelcomeEmbed(config) {
  const title = (config.messages.welcomeTitle || 'Welcome! 👋')
    .replace('{serverName}', config.guildName);

  const embed = new EmbedBuilder()
    .setColor(COLORS.BLURPLE)
    .setTitle(title)
    .setDescription(config.messages.welcomeDescription || 'Complete verification to access the server.')
    .addFields(
      { name: '⏱️ Time Required', value: 'About 2 minutes', inline: true },
      { name: '📋 Total Steps',   value: '4 quick steps',   inline: true },
    )
    .setFooter({ text: `${config.guildName} Verification System` })
    .setTimestamp();
  return withFestiveLook(embed, config.guildId);
}

/**
 * Rules embed — Step 1
 */
function buildRulesEmbed(config) {
  return new EmbedBuilder()
    .setColor(COLORS.YELLOW)
    .setTitle(config.messages.rulesTitle || '📜 Server Rules')
    .setDescription(config.messages.rulesText || 'Please follow the server rules.')
    .setFooter({ text: 'Step 1 of 4 — Read and agree to continue' });
}

/**
 * Role selection embed — Step 2, ek per category
 */
function buildRoleSelectionEmbed(config, categoryIndex) {
  const category = config.roleCategories[categoryIndex];
  const total    = config.roleCategories.length;

  return new EmbedBuilder()
    .setColor(COLORS.GREEN)
    .setTitle(`🏷️ Pick Your Roles — ${category.name}`)
    .setDescription(category.description || `Select your ${category.name.toLowerCase()} below.`)
    .addFields(
      { name: 'Minimum',  value: `${category.minSelect || 1} required`, inline: true },
      { name: 'Maximum',  value: `${category.maxSelect || 5} allowed`,  inline: true },
    )
    .setFooter({ text: `Step 2 of 4 — Category ${categoryIndex + 1} of ${total}` });
}

/**
 * Content preference embed — Step 3 (SFW / SFW+NSFW / NSFW Only)
 */
function buildContentPrefEmbed(config) {
  const sfwMention    = config.roles.travelerRoleId   ? `<@&${config.roles.travelerRoleId}>`  : 'SFW role';
  const nsfwMention   = config.roles.initiateRoleId   ? `<@&${config.roles.initiateRoleId}>`  : 'SFW+NSFW role';
  const nsfwOnlyMention = config.roles.nsfwOnlyRoleId ? `<@&${config.roles.nsfwOnlyRoleId}>` : 'NSFW-only role';

  let desc = `Choose which content you'd like access to:\n\n`;
  desc += `🌞 **SFW Only** → ${sfwMention}\n`;
  desc += `Access to all regular (non-adult) channels\n\n`;

  if (config.settings.nsfwEnabled) {
    desc += `🌗 **SFW + NSFW** → ${nsfwMention}\n`;
    desc += `Access to ALL channels including adult content\n\n`;
    desc += `🔞 **NSFW Only** → ${nsfwOnlyMention}\n`;
    desc += `Access to adult-only channels only\n\n`;
    desc += `*You must be **18+** to select any NSFW option.*`;
  }

  return new EmbedBuilder()
    .setColor(COLORS.PINK)
    .setTitle('🔒 Content Preference')
    .setDescription(desc)
    .setFooter({ text: 'Step 3 of 4 — This can be changed later by a moderator' });
}

/**
 * Introduction prompt embed — Step 4 (button se modal open hoga)
 */
function buildIntroPromptEmbed() {
  return new EmbedBuilder()
    .setColor(COLORS.BLURPLE)
    .setTitle('📝 Write Your Introduction')
    .setDescription(
      `Almost done! Click the button below to fill out your intro.\n\n` +
      `**You'll be asked for:**\n` +
      `• Your name or nickname\n` +
      `• Your age\n` +
      `• Where you're from *(optional)*\n` +
      `• How you found the server\n` +
      `• Something about yourself: your hobbies, what you wish for in this server\n\n` +
      `⚠️ **Please keep kinks out of your introduction.**\n` +
      `Right after this, there's a separate **skippable** form just for:\n` +
      `• Kinks *(optional)*\n` +
      `• Hard limits *(optional)*`
    )
    .setFooter({ text: 'Step 4 of 4 — A moderator will review your intro' });
}

/**
 * Pending embed — user ko submission ke baad milta hai
 */
function buildPendingEmbed() {
  return new EmbedBuilder()
    .setColor(COLORS.YELLOW)
    .setTitle('⏳ Verification Submitted!')
    .setDescription(
      `Your introduction has been sent to the mod team for review.\n\n` +
      `✅ A moderator will check it within **24 hours**.\n` +
      `📩 You'll receive a DM here once you're approved.`
    )
    .setTimestamp();
}

/**
 * Approval DM — user ko verify hone pe milta hai
 */
function buildApprovedEmbed(guildName, roleName) {
  return new EmbedBuilder()
    .setColor(COLORS.GREEN)
    .setTitle('✅ You\'ve Been Verified!')
    .setDescription(
      `Welcome to **${guildName}**! 🎉\n\n` +
      `You've been given the **@${roleName}** role.\n` +
      `Head back to the server and enjoy!`
    )
    .setTimestamp();
}

/**
 * Rejection DM — user ko rejection ke saath reason milta hai
 */
function buildRejectedEmbed(reason, { prefill = false } = {}) {
  const next = prefill
    ? 'Head back to the server and click **🔐 Start Verification** — your previous answers will be pre-filled, so you only need to fix what’s mentioned above.'
    : 'Please go back to the server and restart the verification process, keeping the above in mind.';

  return new EmbedBuilder()
    .setColor(COLORS.RED)
    .setTitle('❌ Verification Needs Attention')
    .setDescription(
      `A moderator reviewed your introduction and needs more information.\n\n` +
      `**Reason:** ${reason}\n\n` +
      next
    )
    .setTimestamp();
}

/**
 * Shown when a rejected member presses Submit without having changed anything since the rejection
 */
function buildNoChangeWarningEmbed(rejection) {
  return new EmbedBuilder()
    .setColor(COLORS.YELLOW)
    .setTitle('⚠️ Nothing has changed yet')
    .setDescription(
      `Your answers are exactly what was rejected <t:${rejectionUnix(rejection)}:R>.\n` +
      `**Reason:** ${clip(rejection.reason, 600)}\n\n` +
      `Moderators will most likely reject it again. Go back and fix what the reason points to — ` +
      `or submit anyway if you believe your answers were fine as they are.`
    );
}

/**
 * Shown above a member's pre-filled answers when they come back after a rejection
 */
function buildPrefillNoticeEmbed(rejection, { rulesFirst = false } = {}) {
  const next = rulesFirst
    ? 'Please read and accept the rules again — then you’ll land on your saved answers.'
    : 'Everything you wrote is filled in below. Change what the reason points to, then press **Submit**.';

  return new EmbedBuilder()
    .setColor(COLORS.ORANGE)
    .setTitle('↩️ Your previous answers are saved')
    .setDescription(
      `Your last submission was rejected <t:${rejectionUnix(rejection)}:R>.\n` +
      `**Reason:** ${clip(rejection.reason, 600)}\n\n` +
      next
    );
}

/**
 * Reminder DM for a member who was rejected and has not resubmitted
 */
function buildRejectionReminderEmbed(guildName, reason, rejectedAt, { prefill = false } = {}) {
  return new EmbedBuilder()
    .setColor(COLORS.ORANGE)
    .setTitle('📬 Your verification is still waiting')
    .setDescription(
      `Your introduction in **${guildName}** was reviewed <t:${Math.floor(rejectedAt.getTime() / 1000)}:R> ` +
      `and needs a few changes.\n\n` +
      `**Reason:** ${clip(reason, 800)}\n\n` +
      `You can still fix it — head back to the server, click **🔐 Start Verification** in the verify channel ` +
      (prefill ? `(your previous answers will be pre-filled) and resubmit with those changes.` : `and resubmit with those changes.`)
    )
    .setTimestamp();
}

/**
 * Mod queue card — mods ko dikhai deta hai (formatted info + Approve/Reject buttons)
 */
function buildModQueueEmbed(member, state, config, crossVerifiedIn = [], rejections = [], extras = {}) {
  const { intro, contentPreference, selectedRoles } = state;
  const roleLines = buildRoleLines(selectedRoles, config);

  const prefLabel = contentPreference === 'NSFW_ONLY'
    ? '🔞 NSFW Only'
    : contentPreference === 'NSFW'
    ? '🌗 SFW + NSFW → @Initiate'
    : '🌞 SFW Only → @Traveler';

  // Account age check — fresh accounts are suspicious
  const accountAgeDays = Math.floor((Date.now() - member.user.createdTimestamp) / 86400000);
  const ageWarning = accountAgeDays < 30 ? '\n⚠️ **Account less than 30 days old**' : '';

  // Personal profile block — Name, Age, Location, Content Pref in one scannable field
  const profileLines = [
    `**Name:** ${intro?.displayName || '_Not provided_'}`,
    `**Age:** ${intro?.age || '_Not provided_'}`,
    intro?.location ? `**Location:** ${intro.location}` : null,
    `**Content:** ${prefLabel}`,
  ].filter(Boolean).join('\n');

  const rejectedBefore = rejections.length;
  const lastRejection  = rejections.at(-1) ?? null;

  const embed = new EmbedBuilder()
    .setColor(rejectedBefore >= 2 ? COLORS.DARK_RED : rejectedBefore === 1 ? COLORS.ORANGE : COLORS.YELLOW)
    .setTitle(
      rejectedBefore >= 2 ? `🚨 Verification Request — Rejected ${rejectedBefore}× Before`
      : rejectedBefore === 1 ? '🔁 Verification Request — Resubmission'
      : '📋 New Verification Request'
    )
    .setFooter({ text: 'Use buttons below to approve or reject' })
    .setThumbnail(member.user.displayAvatarURL({ dynamic: true }))
    .addFields(
      { name: '👤 User',            value: `${member.user.tag}\n<@${member.id}>\nID: \`${member.id}\`${ageWarning}`, inline: true },
      { name: '📅 Joined Server',   value: `<t:${Math.floor(member.joinedTimestamp / 1000)}:R>`, inline: true },
      { name: '🎂 Account Created', value: `<t:${Math.floor(member.user.createdTimestamp / 1000)}:R> (${accountAgeDays}d ago)`, inline: true },
      { name: '👤 Profile',         value: profileLines },
    );

  embed.addFields(
    { name: '🔍 How They Found Us', value: intro?.howFound || '_Not provided_' },
    { name: '📝 Introduction',       value: intro?.aboutYou || '_Not provided_' },
  );

  if (intro?.kinks) {
    embed.addFields({ name: '🔗 Kinks', value: intro.kinks });
  }
  if (intro?.hardLimits) {
    embed.addFields({ name: '🚫 Hard Limits', value: intro.hardLimits });
  }

  embed.addFields({ name: '🏷️ Selected Roles', value: clip(roleLines || '_None_', FIELD_MAX) });

  // The rejected submission is the baseline mods care about; the pending-edit baseline is the fallback
  const rejectionBaseline = lastRejection?.submission ?? null;
  const baseline = rejectionBaseline
    ?? (state.previousIntro ? { intro: state.previousIntro, selectedRoles: state.previousSelectedRoles } : null);

  if (lastRejection) {
    addFieldWithinBudget(embed, `⚠️ Previously Rejected (${rejectedBefore}×)`, describeLastRejection(lastRejection), 4);
  }

  if (baseline) {
    const changes  = diffSubmissions(baseline, { intro, selectedRoles, contentPreference }, config);
    const noChange = rejectionBaseline
      ? '🚩 **No changes** — resubmitted exactly as it was rejected.'
      : '_No changes detected_';
    addFieldWithinBudget(
      embed,
      rejectionBaseline ? `✏️ Changes Since Rejection #${lastRejection.rejectionNo}` : '✏️ Changes from Previous Submission',
      changes.length > 0 ? changes.join('\n') : noChange,
    );
  }

  // Risk signals sit right under the rejection banner (or the profile block); the older rejection list follows
  let anchor = lastRejection ? 5 : 4;
  const riskLines = buildRiskLines(extras.risk, extras.crossRejected);
  if (riskLines && addFieldWithinBudget(embed, '🚩 Risk Signals', riskLines, anchor)) anchor += 1;

  if (rejectedBefore >= 2) {
    addFieldWithinBudget(embed, '📜 Earlier Rejections', describeRejectionList(rejections.slice(0, -1)), anchor);
  }

  if (crossVerifiedIn.length > 0) {
    embed.addFields({
      name:  '🌐 Cross-Server',
      value: `✅ Already verified in: **${crossVerifiedIn.join(', ')}**`,
    });
  }

  embed.setTimestamp();

  return embed;
}

/**
 * Auto-verify embed — returning verified member ke liye
 */
function buildAutoVerifyEmbed(guildName, roleName, firstJoinedTimestamp) {
  return new EmbedBuilder()
    .setColor(COLORS.CYAN)
    .setTitle('⚡ Welcome Back! Auto-Verified')
    .setDescription(
      `Hey! You were previously a verified member of **${guildName}**.\n\n` +
      `You've been automatically re-assigned the **@${roleName}** role.\n` +
      `No need to verify again. Welcome back! 🎉`
    )
    .addFields(
      { name: '📅 First Joined', value: `<t:${Math.floor(firstJoinedTimestamp / 1000)}:D>`, inline: true },
    )
    .setTimestamp();
}

/**
 * Public intro embed — approval ke baad intro channel mein post hota hai
 *
 * Sab fields DYNAMIC hain — sirf wahi show hoga jo user ne fill kiya.
 * Gender + Pronouns config ke roleCategories se extract hote hain.
 * Title = "{displayName} joined!" (not generic "New Member Introduction")
 */
function buildPublicIntroEmbed(member, state, config) {
  const { intro, contentPreference, selectedRoles } = state;

  // ---- Content access badge ----
  const badge = contentPreference === 'NSFW_ONLY'
    ? '🔞 NSFW Only'
    : contentPreference === 'NSFW'
    ? '🌗 SFW + NSFW'
    : '🌞 SFW Only';

  // ---- All role categories → one compact block (bold category name + values per line) ----
  const roleLines = config.roleCategories
    .map((cat, i) => {
      const ids = selectedRoles?.[i] || [];
      if (!ids.length) return null;
      const labels = ids
        .map(id => {
          const r = cat.roles.find(role => role.id === id);
          return r ? `${r.emoji || ''} ${r.label}`.trim() : null;
        })
        .filter(Boolean)
        .join(', ');
      return labels ? `**${cat.name}:** ${labels}` : null;
    })
    .filter(Boolean)
    .join('\n');

  // ---- Build embed ----
  const displayName = intro?.displayName || member.user.displayName;

  const embed = new EmbedBuilder()
    .setColor(COLORS.BLURPLE)
    .setTitle(`👋 ${displayName} joined!`)
    .setThumbnail(member.user.displayAvatarURL({ dynamic: true }))
    .setDescription(`Say hello to our newest member! 🎉`);

  // About Me — always shown (required field)
  if (intro?.aboutYou) {
    embed.addFields({ name: '💬 About Me', value: intro.aboutYou });
  }

  // Inline trio: Location | Age | Access
  if (intro?.location) {
    embed.addFields({ name: '📍 Location', value: intro.location, inline: true });
  }
  if (intro?.age) {
    embed.addFields({ name: '🎂 Age', value: intro.age, inline: true });
  }
  embed.addFields({ name: '🔒 Access', value: badge, inline: true });

  // Role categories block — full width, easy to scan
  if (roleLines) {
    embed.addFields({ name: '🏷️ Roles', value: roleLines });
  }

  // How they found us
  if (intro?.howFound) {
    embed.addFields({ name: '🔍 How I Found Here', value: intro.howFound });
  }

  // Kinks & Hard Limits — only show if user provided them (optional step)
  if (intro?.kinks) {
    embed.addFields({ name: '🔗 Kinks', value: intro.kinks });
  }
  if (intro?.hardLimits) {
    embed.addFields({ name: '🚫 Hard Limits', value: intro.hardLimits });
  }

  embed
    .setFooter({ text: `Discord: ${member.user.tag}` })
    .setTimestamp();

  return withFestiveLook(embed, config?.guildId ?? member.guild?.id);
}

/**
 * Verify panel embed — persistent message jo verify channel mein ek baar post hota hai
 * Saare unverified users isko dekhte hain aur button click karte hain
 */
function buildVerifyPanelEmbed(config) {
  const title = (config.messages.welcomeTitle || 'Welcome! 👋 Let\'s Get You Verified')
    .replace('{serverName}', config.guildName);

  const embed = new EmbedBuilder()
    .setColor(COLORS.BLURPLE)
    .setTitle(title)
    .setDescription(config.messages.welcomeDescription || 'Click the button below to start verification and unlock the server.')
    .addFields(
      { name: '⏱️ Time Required',    value: 'About 3 minutes',                                     inline: true },
      { name: '📋 Steps',            value: '4 quick steps + optional kinks form',                  inline: true },
      { name: '🔄 Already started?', value: 'Click the button — it will continue or show your status.', inline: false },
    )
    .setFooter({ text: `${config.guildName} • Verification System` });
  return withFestiveLook(embed, config.guildId);
}

/**
 * Part 2 prompt embed — location + hard limits (optional)
 * Intro modal submit ke baad dikhta hai
 */
function buildKinksStepEmbed() {
  return new EmbedBuilder()
    .setColor(COLORS.PINK)
    .setTitle('🔗 Kinks & Hard Limits (Optional)')
    .setDescription(
      `This step is **completely optional** — both fields can be left blank.\n\n` +
      `• 🔗 **Kinks** — your interests and turn-ons\n` +
      `• 🚫 **Hard limits** — things you absolutely won't engage with\n\n` +
      `Hit **Add Kinks & Limits** to open the form, or **Skip & Submit** to go straight to submission.`
    )
    .setFooter({ text: 'Optional — you can skip this' });
}

/**
 * Verified log embed — verifiedLogChannel mein post hota hai jab mod approve kare
 */
function buildVerifiedLogEmbed(member, modUser, roleName) {
  const accountAgeDays = Math.floor((Date.now() - member.user.createdTimestamp) / 86400000);
  return new EmbedBuilder()
    .setColor(COLORS.GREEN)
    .setTitle('✅ Member Verified')
    .setThumbnail(member.user.displayAvatarURL({ dynamic: true }))
    .addFields(
      { name: '👤 User',         value: `${member.user.tag}\n<@${member.id}>`, inline: true },
      { name: '🎭 Role Assigned', value: `@${roleName}`,                        inline: true },
      { name: '👮 Approved By',   value: modUser.tag,                            inline: true },
    )
    .setFooter({ text: `Account age: ${accountAgeDays}d` })
    .setTimestamp();
}

/**
 * Rejected log embed — rejectedLogChannel mein post hota hai jab mod reject kare
 */
function buildRejectedLogEmbed(member, modUser, reason) {
  const accountAgeDays = Math.floor((Date.now() - member.user.createdTimestamp) / 86400000);
  return new EmbedBuilder()
    .setColor(COLORS.RED)
    .setTitle('❌ Verification Rejected')
    .setThumbnail(member.user.displayAvatarURL({ dynamic: true }))
    .addFields(
      { name: '👤 User',       value: `${member.user.tag}\n<@${member.id}>`, inline: true },
      { name: '👮 Rejected By', value: modUser.tag,                           inline: true },
      { name: '📝 Reason',      value: reason },
    )
    .setFooter({ text: `Account age: ${accountAgeDays}d` })
    .setTimestamp();
}

/**
 * Full archived submission of one rejection — used in the rejected log channel and the mod history viewer.
 * Worst case (every field at its modal limit) stays well under Discord's 6000-char embed cap.
 */
function buildRejectionDetailEmbed(rejection, config, { user = null } = {}) {
  const submission = rejection.submission;
  const isRepeat   = rejection.rejectionNo >= 2;

  const embed = new EmbedBuilder()
    .setColor(isRepeat ? COLORS.DARK_RED : COLORS.RED)
    .setTitle(isRepeat ? `🔁 Rejected Again — Attempt #${rejection.rejectionNo}` : '❌ Verification Rejected — Attempt #1')
    .setTimestamp(rejection.rejectedAt)
    .addFields(
      { name: '👤 User',        value: `${user ? `${user.tag}\n` : ''}<@${rejection.userId}>\nID: \`${rejection.userId}\``, inline: true },
      { name: '👮 Rejected By', value: rejectedByLabel(rejection), inline: true },
      { name: '📝 Reason',      value: clip(reasonWithPreset(rejection), FIELD_MAX) },
    );

  if (user) {
    const accountAgeDays = Math.floor((Date.now() - user.createdTimestamp) / 86400000);
    embed
      .setThumbnail(user.displayAvatarURL({ dynamic: true }))
      .setFooter({ text: `Account age: ${accountAgeDays}d` });
  }

  if (!submission) {
    embed.addFields({
      name:  '📦 Submission',
      value: rejection.purgedAt
        ? '🗑️ Deleted by the retention policy. Reason, mod and date are kept.'
        : '_Not archived — this rejection happened before submissions were being saved._',
    });
    return embed;
  }

  addSubmissionFields(embed, submission, config);
  return embed;
}

/**
 * Profile, how-found, introduction, kinks, limits and roles of a stored submission
 * ({ intro, contentPreference, selectedRoles }). Shared by the rejection viewer and the member dossier.
 */
function addSubmissionFields(embed, submission, config) {
  const intro = submission?.intro ?? {};

  const profileLines = [
    `**Name:** ${intro.displayName || '_Not provided_'}`,
    `**Age:** ${intro.age || '_Not provided_'}`,
    intro.location ? `**Location:** ${intro.location}` : null,
    `**Content:** ${PREF_LABELS[submission?.contentPreference] ?? '_Not set_'}`,
  ].filter(Boolean).join('\n');

  embed.addFields(
    { name: '👤 Profile',           value: clip(profileLines, FIELD_MAX) },
    { name: '🔍 How They Found Us', value: clip(intro.howFound || '_Not provided_', FIELD_MAX) },
    { name: '📝 Introduction',      value: clip(intro.aboutYou || '_Not provided_', FIELD_MAX) },
  );
  if (intro.kinks)      addFieldWithinBudget(embed, '🔗 Kinks', intro.kinks);
  if (intro.hardLimits) addFieldWithinBudget(embed, '🚫 Hard Limits', intro.hardLimits);

  const roleLines = buildRoleLines(submission?.selectedRoles, config);
  if (roleLines) addFieldWithinBudget(embed, '🏷️ Selected Roles', roleLines);
}

/**
 * Second log card for repeat rejections — what changed since the previous rejection + the timeline.
 * Returns null for a first rejection (nothing to compare).
 */
function buildRejectionContextEmbed(rejection, previous, config) {
  if (previous.length === 0) return null;
  const last = previous.at(-1);

  const embed = new EmbedBuilder()
    .setColor(COLORS.DARK_RED)
    .setTitle(`📜 Rejection History — ${rejection.rejectionNo} Total`);

  let diffValue = '_Previous submission was not archived — nothing to compare._';
  if (rejection.submission && last.submission) {
    const changes = diffSubmissions(last.submission, rejection.submission, config);
    diffValue = changes.length > 0
      ? changes.join('\n')
      : '🚩 **No changes** — resubmitted exactly as it was rejected.';
  }
  addFieldWithinBudget(embed, `✏️ Changes Since Rejection #${last.rejectionNo}`, diffValue);
  addFieldWithinBudget(embed, '🗂️ Earlier Rejections', describeRejectionList(previous));

  return embed;
}

/**
 * Rejected log channel payloads: the full submission card, plus a history card for repeat rejections.
 * Two messages because all embeds in one message share Discord's 6000-char cap.
 */
function buildRejectedLogMessages(member, rejection, history, config) {
  const previous = history.filter(r => r.rejectionNo < rejection.rejectionNo);
  const context  = buildRejectionContextEmbed(rejection, previous, config);

  return [
    { embeds: [buildRejectionDetailEmbed(rejection, config, { user: member.user })] },
    ...(context ? [{ embeds: [context] }] : []),
  ];
}

/**
 * Timeline of every rejection of one member — ephemeral, opened from the mod queue History button
 */
function buildRejectionHistoryEmbed(userId, rejections) {
  const shown = rejections.slice(-15).reverse();
  const lines = shown.map(r => {
    const by = r.rejectedBy ? ` · <@${r.rejectedBy}>` : '';
    return `${archiveMarker(r)} **#${r.rejectionNo}** · <t:${rejectionUnix(r)}:d>${by} — ${clip(r.reason, 160)}`;
  });
  if (rejections.length > shown.length) lines.push(`_…and ${rejections.length - shown.length} older_`);

  return new EmbedBuilder()
    .setColor(COLORS.DARK_RED)
    .setTitle(`📜 Rejection History — ${rejections.length}× Rejected`)
    .setDescription(clip(`Member: <@${userId}> (\`${userId}\`)\n\n${lines.join('\n')}`, 4096))
    .setFooter({ text: '📦 archived · 🗑️ deleted by retention · ❔ not archived · pick an entry below to view it' });
}

/**
 * Mod panel embed — #mod-panel mein pinned rehta hai, stats + subscriber count dikhata hai
 */
function buildModPanelEmbed(stats, subscriberCount, days = 7, guildId = null) {
  const avgTime    = stats.avgVerifyHours > 0 ? `${stats.avgVerifyHours}h` : 'N/A';
  const rangeLabel = days === 0 ? 'All Time' : `Last ${days} Days`;
  const embed = new EmbedBuilder()
    .setColor(COLORS.BLURPLE)
    .setTitle('🤖 VerifyBot — Mod Panel')
    .setDescription(`📅 Showing: **${rangeLabel}**`)
    .addFields(
      // Row 1 — activity (last 7 days)
      { name: '📥 Joins (7d)',      value: `**${stats.joins}**`,        inline: true },
      { name: '✅ Verified',        value: `**${stats.verified}**`,     inline: true },
      { name: '❌ Rejected',        value: `**${stats.rejected}**`,     inline: true },
      // Row 2 — timing (blank fills 3rd slot to keep grid even)
      { name: '⚡ Auto-Verified',   value: `**${stats.autoVerified}**`, inline: true },
      { name: '⏱️ Avg Verify Time', value: `**${avgTime}**`,            inline: true },
      { name: '​',             value: '​',                    inline: true },
      // Divider
      { name: '​',             value: '──────────────────────',    inline: false },
      // Row 3 — current queue status
      { name: '👥 Not Started',      value: `**${stats.totalUnverified}**`,     inline: true },
      { name: '⏳ Pending Review',   value: `**${stats.totalPendingReview}**`,  inline: true },
      { name: '🚪 Left Unverified',  value: `**${stats.totalLeftUnverified}**`, inline: true },
      // Row 4
      { name: '❌ Awaiting Resubmission', value: `**${stats.totalAwaitingResubmission ?? 0}**`, inline: true },
      { name: '🔔 Subscribed Mods',  value: `**${subscriberCount}**`,           inline: true },
    )
    .setFooter({ text: 'Last refreshed' })
    .setTimestamp();
  return withFestiveLook(embed, guildId);
}

/**
 * Rejection reasons breakdown — ephemeral, shown from mod panel
 */
function buildRejectionStatsEmbed(reasons, days) {
  const rangeLabel = days === 0 ? 'All Time' : `Last ${days} Days`;
  const desc = reasons.length === 0
    ? '_No rejections recorded in this period._'
    : reasons.map((r, i) => `**${i + 1}.** ${r.reason} — \`${r.count}×\``).join('\n');
  return new EmbedBuilder()
    .setColor(COLORS.RED)
    .setTitle(`📊 Top Rejection Reasons — ${rangeLabel}`)
    .setDescription(desc)
    .setTimestamp();
}

// Default reminder text — mods can override title/message from the mod panel.
// {server} is replaced with the server name.
const DEFAULT_REMINDER_TITLE   = '⏰ Reminder — Complete Your Verification!';
const DEFAULT_REMINDER_MESSAGE =
  `Hey! You haven't completed your verification in **{server}** yet.\n\n` +
  `Head back to the server and click the **🔐 Start Verification** button in the verify channel.`;

/**
 * Reminder DM — unverified member ko milta hai after reminderHours
 * verifSettings.reminderTitle / reminderMessage (optional) = mod's custom text.
 * Auto-kick warning is always appended when auto-kick is on, so a custom message can't hide it.
 */
function buildReminderDMEmbed(guildName, autoKickEnabled, autoKickHours, verifSettings = {}) {
  const customMessage = verifSettings?.reminderMessage?.trim();
  const customTitle   = verifSettings?.reminderTitle?.trim();

  let desc = (customMessage || DEFAULT_REMINDER_MESSAGE).split('{server}').join(guildName);
  if (autoKickEnabled && autoKickHours > 0) {
    desc += `\n\n⚠️ You have **${autoKickHours} hours from joining** to complete verification — after that you'll be removed from the server.`;
  } else if (!customMessage) {
    desc += `\n\nTake your time — just don't forget to complete it! 😊`;
  }
  return new EmbedBuilder()
    .setColor(COLORS.YELLOW)
    .setTitle(customTitle || DEFAULT_REMINDER_TITLE)
    .setDescription(desc)
    .setTimestamp();
}

/**
 * Kick DM — auto-kicked member ko milta hai with optional invite link
 */
function buildKickDMEmbed(guildName, inviteLink) {
  let desc = `You've been removed from **${guildName}** because you didn't complete the verification process in time.\n\n`;
  desc += inviteLink
    ? `You're welcome to rejoin and try again:\n${inviteLink}`
    : `If you'd like to rejoin, please ask a server member for an invite link.`;
  return new EmbedBuilder()
    .setColor(COLORS.RED)
    .setTitle('🚪 Removed — Verification Timeout')
    .setDescription(desc)
    .setTimestamp();
}

/**
 * Verification settings embed — mod panel settings page
 */
function buildVerifSettingsEmbed(settings) {
  const s = settings || {};
  const stopDays = getReminderStopDays(s);
  const reminderStop = stopDays > 0
    ? `stops **${stopDays} day${stopDays === 1 ? '' : 's'}** after joining`
    : 'no end date';
  const reminderStatus = s.reminderEnabled
    ? `✅ ON — reminder after **${s.reminderHours ?? 12}h**, ${reminderStop}`
    : '❌ OFF';
  const kickStatus = s.autoKickEnabled
    ? `✅ ON — kick after **${s.autoKickHours ?? 24}h**`
    : '❌ OFF';
  const inviteStatus = s.kickInviteEnabled
    ? (s.kickInviteLink ? `✅ ON — \`${s.kickInviteLink}\`` : '✅ ON — *(no link set — edit to add)*')
    : '❌ OFF';
  const modsRoleStatus = s.modsRoleId ? `<@&${s.modsRoleId}>` : '*(not set)*';
  const reminderTextStatus = (s.reminderTitle?.trim() || s.reminderMessage?.trim())
    ? '✏️ Custom — use 👁️ Preview to see it'
    : 'Default';
  const retentionDays  = s.rejectionRetentionDays ?? 0;
  const retentionStatus = retentionDays > 0
    ? `🗑️ Deleted **${retentionDays} days** after rejection — the saved submission *and* its rejected-log copy.\n*Reason, mod and date are kept.*`
    : '♾️ **Indefinite** — rejected submissions are kept (encrypted in the database).';
  const rejectionReminderDays = s.rejectionReminderDays ?? 0;
  const rejectionReminderStatus = rejectionReminderDays > 0
    ? `✅ ON — one DM, **${rejectionReminderDays} days** after a rejection if they still haven't resubmitted.`
    : '❌ OFF';

  return new EmbedBuilder()
    .setColor(COLORS.BLURPLE)
    .setTitle('⚙️ Verification Settings')
    .setDescription('Configure auto-reminder and auto-kick for unverified members.')
    .addFields(
      { name: '⏰ Reminder DM',       value: reminderStatus },
      { name: '📝 Reminder Message',  value: reminderTextStatus },
      { name: '🔕 Stop / Snooze in DM', value: areReminderButtonsEnabled(s)
          ? '✅ ON — members can stop their reminders, or snooze them (1, 3, 7 or custom days) and get one more reminder after'
          : '❌ OFF' },
      { name: '🚪 Auto-Kick',         value: kickStatus },
      { name: '🔗 Invite Link',        value: `${inviteStatus}\n*(sent on kick and unverified-leave DM)*` },
      { name: '👮 Mods Role',          value: `${modsRoleStatus}\n*(mentioned in unverified-leave DM)*` },
      { name: '🗃️ Rejected Submissions', value: retentionStatus },
      { name: '📬 Rejected-Member Reminder', value: `${rejectionReminderStatus}\n*(only members still in the server whose last rejection is unresolved)*` },
    )
    .setFooter({ text: 'Toggle buttons to turn on/off · Edit Hours & Link to change values' });
}

/**
 * Unverified members list — ephemeral, shown from mod panel 📋 Members button
 * notStarted  = DB rows for members who haven't submitted yet
 * pendingReview = DB rows for members who submitted and are waiting for mod approval
 */
function buildUnverifiedListEmbed(notStarted, pendingReview) {
  const formatList = (arr) => {
    if (arr.length === 0) return '_None_';
    const lines = arr.slice(0, 15).map((m, i) => {
      const ts = m.first_joined_at
        ? `<t:${Math.floor(new Date(m.first_joined_at).getTime() / 1000)}:R>`
        : 'Unknown';
      const reminded = m.reminder_sent_at ? ' 📬' : '';
      return `${i + 1}. <@${m.discord_user_id}> — joined ${ts}${reminded}`;
    });
    const overflow = arr.length > 15 ? `\n_...and ${arr.length - 15} more_` : '';
    return lines.join('\n') + overflow;
  };

  const total = notStarted.length + pendingReview.length;

  return new EmbedBuilder()
    .setColor(COLORS.YELLOW)
    .setTitle(`👥 Unverified Members — ${total} total`)
    .addFields(
      { name: `🔄 Not Started / In Progress (${notStarted.length})`, value: formatList(notStarted) },
      { name: `⏳ Pending Mod Review (${pendingReview.length})`,       value: formatList(pendingReview) },
    )
    .setFooter({ text: '📬 = reminder already sent  |  Showing up to 50 members total' })
    .setTimestamp();
}

/**
 * Generic error embed
 */
function buildErrorEmbed(message) {
  return new EmbedBuilder()
    .setColor(COLORS.RED)
    .setTitle('❌ Something Went Wrong')
    .setDescription(message || 'An unexpected error occurred. Please try again or contact a moderator.')
    .setTimestamp();
}

/**
 * Edit menu embed — user apne pending submission ke specific parts edit kar sake
 */
function buildEditMenuEmbed(state, config) {
  const intro = state?.intro ?? {};
  const pref  = state?.contentPreference;

  const prefLabels = { SFW: '🌞 SFW Only', NSFW: '🌗 SFW + NSFW', NSFW_ONLY: '🔞 NSFW Only' };

  const fields = [
    { name: '📛 Name',    value: intro.displayName || '_not set_', inline: true },
    { name: '🎂 Age',     value: String(intro.age  || '_not set_'), inline: true },
    { name: '📍 Location', value: intro.location   || '_not set_', inline: true },
    { name: '🎭 Content Preference', value: prefLabels[pref] || '_not set_', inline: true },
    { name: '🔞 Kinks',       value: intro.kinks      ? '✅ Provided' : '_not provided_', inline: true },
    { name: '🚫 Hard Limits', value: intro.hardLimits ? '✅ Provided' : '_not provided_', inline: true },
    {
      name:  '📝 About You',
      value: intro.aboutYou
        ? (intro.aboutYou.length > 120 ? intro.aboutYou.slice(0, 120) + '…' : intro.aboutYou)
        : '_not set_',
      inline: false,
    },
  ];

  if (config?.settings?.requireRoleSelection && state?.selectedRoles) {
    const allIds = Object.values(state.selectedRoles).flat();
    fields.push({
      name:  '🏷️ Selected Roles',
      value: allIds.length > 0 ? allIds.map(id => `<@&${id}>`).join(', ') : '_none_',
      inline: false,
    });
  }

  return new EmbedBuilder()
    .setColor(0x5865F2)
    .setTitle('✏️ Edit Your Submission')
    .setDescription('Select what you\'d like to change. Click **Submit** when you\'re ready to resubmit.')
    .addFields(fields)
    .setFooter({ text: 'Only the sections you edit will change — the rest stays as-is.' });
}

module.exports = {
  buildWelcomeEmbed,
  buildVerifyPanelEmbed,
  buildRulesEmbed,
  buildRoleSelectionEmbed,
  buildContentPrefEmbed,
  buildIntroPromptEmbed,
  buildKinksStepEmbed,
  buildPendingEmbed,
  buildApprovedEmbed,
  buildRejectedEmbed,
  buildPublicIntroEmbed,
  buildModQueueEmbed,
  buildAutoVerifyEmbed,
  buildVerifiedLogEmbed,
  buildRejectedLogEmbed,
  buildRejectedLogMessages,
  buildRejectionDetailEmbed,
  buildRejectionHistoryEmbed,
  addSubmissionFields,
  buildRejectionReminderEmbed,
  buildPrefillNoticeEmbed,
  buildNoChangeWarningEmbed,
  diffSubmissions,
  clip,
  buildModPanelEmbed,
  buildRejectionStatsEmbed,
  buildReminderDMEmbed,
  DEFAULT_REMINDER_TITLE,
  DEFAULT_REMINDER_MESSAGE,
  buildKickDMEmbed,
  buildVerifSettingsEmbed,
  buildEditMenuEmbed,
  buildErrorEmbed,
  buildUnverifiedListEmbed,
};
