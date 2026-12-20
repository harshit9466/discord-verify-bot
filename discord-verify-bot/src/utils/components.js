// ============================================================
// COMPONENTS — Discord UI elements (Buttons, Dropdowns, Modals)
//
// Discord ke 3 main interactive elements:
//   1. Button — click karo
//   2. StringSelectMenu — dropdown se choose karo
//   3. Modal — popup form (like a dialog box)
//
// CustomId Format (IMPORTANT):
//   "verif:{action}:{sub}:{guildId}:{userId}"
//
//   Har button/menu ke customId mein guildId aur userId encode hote hain
//   taaki DMs mein bhi pata chale kaunse guild ke liye hai.
//   Discord customId max length = 100 characters.
// ============================================================

const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  StringSelectMenuBuilder,
  StringSelectMenuOptionBuilder,
  RoleSelectMenuBuilder,
  ModalBuilder,
  LabelBuilder,
  TextInputBuilder,
  TextInputStyle,
} = require('discord.js');
const { REJECTION_PRESETS } = require('./rejectionPresets');
const { getReminderStopDays, areReminderButtonsEnabled, SNOOZE_PRESET_DAYS, MAX_SNOOZE_DAYS } = require('./reminderWindow');
const themeState = require('../theme/themeState');

// ============================================================
// BUTTONS
// ============================================================

/**
 * "Begin Verification" button — DM mode mein per-user message ke saath aata hai
 * customId: verif:begin:{guildId}:{userId}
 */
function buildBeginButton(guildId, userId) {
  const btn = new ButtonBuilder()
    .setCustomId(`verif:begin:${guildId}:${userId}`)
    .setLabel('Begin Verification →')
    .setStyle(ButtonStyle.Primary)
    .setEmoji('🔐');

  return new ActionRowBuilder().addComponents(btn);
}

/**
 * Persistent "Start Verification" button — verify channel mein EK baar post hoga
 * Koi bhi unverified user click kar sakta hai — no userId in customId
 * customId: verif:begin:{guildId}
 */
function buildPersistentVerifyButton(guildId) {
  const btn = new ButtonBuilder()
    .setCustomId(`verif:begin:${guildId}`)
    .setLabel('🔐 Start Verification')
    .setStyle(ButtonStyle.Primary);

  return new ActionRowBuilder().addComponents(btn);
}

/**
 * "Edit & Resubmit" button — jab user pehle se PENDING state mein ho
 * Ephemeral "pending" message ke saath dikhta hai — restart ka option deta hai
 * customId: verif:restart:{guildId}:{userId}
 */
function buildRestartVerifyButton(guildId, userId) {
  const restart = new ButtonBuilder()
    .setCustomId(`verif:restart:${guildId}:${userId}`)
    .setLabel('✏️ Edit & Resubmit')
    .setStyle(ButtonStyle.Secondary);

  return new ActionRowBuilder().addComponents(restart);
}

/**
 * Rules agree/disagree buttons — Step 1
 */
function buildRulesButtons(guildId, userId) {
  const agree = new ButtonBuilder()
    .setCustomId(`verif:rules:agree:${guildId}:${userId}`)
    .setLabel('✅ I Agree to the Rules')
    .setStyle(ButtonStyle.Success);

  const disagree = new ButtonBuilder()
    .setCustomId(`verif:rules:disagree:${guildId}:${userId}`)
    .setLabel('❌ I Do Not Agree')
    .setStyle(ButtonStyle.Danger);

  return new ActionRowBuilder().addComponents(agree, disagree);
}

/**
 * Role selection dropdown — Step 2, ek per category
 * currentSelections = already selected role IDs (for editing later)
 *
 * BUG FIX: setDefault(false) unconditionally call karne se discord.js internally
 * kuch versions mein maxValues reset kar deta tha. Fix: sirf setDefault(true) call karo
 * jab role actually pre-selected ho.
 * Also: addOptions() PEHLE call karo, phir setMinValues/setMaxValues — ordering matters.
 */
function buildRoleSelectMenu(config, categoryIndex, guildId, userId, currentSelections = []) {
  const category = config.roleCategories[categoryIndex];

  const options = category.roles.map(role => {
    const option = new StringSelectMenuOptionBuilder()
      .setValue(role.id)
      .setLabel(role.label)
      .setEmoji(role.emoji || '🔹');

    // ONLY call setDefault(true) when this role is actually pre-selected.
    // Calling setDefault(false) unconditionally interferes with maxValues in discord.js.
    if (currentSelections.includes(role.id)) {
      option.setDefault(true);
    }

    // setDescription sirf tab call karo jab value ho — empty string Discord reject karta hai
    if (role.description && role.description.trim().length > 0) {
      option.setDescription(role.description.trim());
    }

    return option;
  });

  // Explicit Number() conversion — JSON se aaye values kabhi kabhi string hote hain
  const minValues = Math.max(1, Number(category.minSelect) || 1);
  const maxValues = Math.min(
    Math.max(1, Number(category.maxSelect) || 1),
    options.length,
  );

  // addOptions() PEHLE — phir constraints set karo
  const menu = new StringSelectMenuBuilder()
    .setCustomId(`verif:select:${categoryIndex}:${guildId}:${userId}`)
    .setPlaceholder(`Select ${category.name} (min ${minValues}, max ${maxValues})...`)
    .addOptions(options)
    .setMinValues(minValues)
    .setMaxValues(maxValues);

  return new ActionRowBuilder().addComponents(menu);
}

/**
 * Content preference buttons — Step 3
 * Teen options (jab nsfwEnabled = true):
 *   SFW Only   → @Traveler
 *   SFW + NSFW → @Initiate
 *   NSFW Only  → @nsfwOnly role
 */
function buildContentPrefButtons(guildId, userId, nsfwEnabled) {
  const sfwBtn = new ButtonBuilder()
    .setCustomId(`verif:content:sfw:${guildId}:${userId}`)
    .setLabel('🌞 SFW Only')
    .setStyle(ButtonStyle.Success);

  const buttons = [sfwBtn];

  if (nsfwEnabled) {
    const bothBtn = new ButtonBuilder()
      .setCustomId(`verif:content:nsfw:${guildId}:${userId}`)
      .setLabel('🌗 SFW + NSFW')
      .setStyle(ButtonStyle.Primary);

    const nsfwOnlyBtn = new ButtonBuilder()
      .setCustomId(`verif:content:nsfw_only:${guildId}:${userId}`)
      .setLabel('🔞 NSFW Only')
      .setStyle(ButtonStyle.Danger);

    buttons.push(bothBtn, nsfwOnlyBtn);
  }

  return new ActionRowBuilder().addComponents(...buttons);
}

/**
 * "Fill Out Introduction" button — Step 4 (modal trigger)
 */
function buildOpenIntroButton(guildId, userId) {
  const btn = new ButtonBuilder()
    .setCustomId(`verif:intro:open:${guildId}:${userId}`)
    .setLabel('📝 Fill Out Introduction')
    .setStyle(ButtonStyle.Primary);

  return new ActionRowBuilder().addComponents(btn);
}

/**
 * Mod queue action buttons — Approve / Reject / View Profile
 */
function buildModQueueButtons(guildId, userId, rejectionCount = 0) {
  const approve = new ButtonBuilder()
    .setCustomId(`verif:mod:approve:${guildId}:${userId}`)
    .setLabel('✅ Approve')
    .setStyle(ButtonStyle.Success);

  const reject = new ButtonBuilder()
    .setCustomId(`verif:mod:reject:${guildId}:${userId}`)
    .setLabel('❌ Reject')
    .setStyle(ButtonStyle.Danger);

  const viewProfile = new ButtonBuilder()
    .setURL(`https://discord.com/users/${userId}`)
    .setLabel('🔎 View Profile')
    .setStyle(ButtonStyle.Link);

  const buttons = [approve, reject];

  if (rejectionCount > 0) {
    buttons.push(
      new ButtonBuilder()
        .setCustomId(`verif:mod:history:${guildId}:${userId}`)
        .setLabel(`📜 History (${rejectionCount})`)
        .setStyle(ButtonStyle.Secondary),
    );
  }

  buttons.push(viewProfile);
  return new ActionRowBuilder().addComponents(...buttons);
}

/**
 * Dropdown under the rejection history timeline — "timeline" or one rejection's full submission.
 * Discord caps a select menu at 25 options, so the 24 most recent rejections are offered.
 */
function buildRejectionHistorySelect(guildId, userId, rejections, selected = 'timeline') {
  const options = [
    new StringSelectMenuOptionBuilder()
      .setValue('timeline')
      .setLabel('Timeline overview')
      .setEmoji('📜')
      .setDefault(selected === 'timeline'),
    ...rejections.slice(-24).reverse().map(r => {
      const reason = r.reason.length > 100 ? r.reason.slice(0, 99) + '…' : r.reason;
      return new StringSelectMenuOptionBuilder()
        .setValue(String(r.rejectionNo))
        .setLabel(`#${r.rejectionNo} · ${r.rejectedAt.toISOString().slice(0, 10)}`)
        .setDescription(reason)
        .setDefault(selected === String(r.rejectionNo));
    }),
  ];

  return new ActionRowBuilder().addComponents(
    new StringSelectMenuBuilder()
      .setCustomId(`verif:mod:histview:${guildId}:${userId}`)
      .setPlaceholder('View a full submission...')
      .addOptions(options),
  );
}

// ============================================================
// MODALS (Popup Forms)
// ============================================================

/**
 * Introduction modal — Part 1 of 2
 * Fields: displayName, age, howFound, aboutYou
 * Kinks + hard limits → separate skippable Part 2 (buildKinksModal)
 */
function buildIntroModal(guildId, userId, prefill = {}) {
  const modal = new ModalBuilder()
    .setCustomId(`verif:modal:intro:${guildId}:${userId}`)
    .setTitle('Your Introduction');

  const displayName = new TextInputBuilder()
    .setCustomId('displayName')
    .setLabel('What should we call you?')
    .setStyle(TextInputStyle.Short)
    .setPlaceholder('Your name or nickname (e.g. Alex, Luna)')
    .setMinLength(2)
    .setMaxLength(32)
    .setRequired(true);
  if (prefill.displayName) displayName.setValue(prefill.displayName);

  const age = new TextInputBuilder()
    .setCustomId('age')
    .setLabel('How old are you?')
    .setStyle(TextInputStyle.Short)
    .setPlaceholder('Just a number, e.g. 22')
    .setMinLength(1)
    .setMaxLength(3)
    .setRequired(true);
  if (prefill.age) age.setValue(String(prefill.age));

  const howFound = new TextInputBuilder()
    .setCustomId('howFound')
    .setLabel('How did you find our server?')
    .setStyle(TextInputStyle.Short)
    .setPlaceholder('Friend, Reddit, Google, Twitter, etc.')
    .setMinLength(2)
    .setMaxLength(200)
    .setRequired(true);
  if (prefill.howFound) howFound.setValue(prefill.howFound);

  const aboutYou = new TextInputBuilder()
    .setCustomId('aboutYou')
    .setLabel('About you (no kinks, separate form for those)')
    .setStyle(TextInputStyle.Paragraph)
    .setPlaceholder('Something about you, your hobbies, what you wish for in this server...')
    .setMinLength(10)
    .setMaxLength(1000)
    .setRequired(true);
  if (prefill.aboutYou) aboutYou.setValue(prefill.aboutYou);

  const location = new TextInputBuilder()
    .setCustomId('location')
    .setLabel('Where are you from? (optional)')
    .setStyle(TextInputStyle.Short)
    .setPlaceholder('City, Country — e.g. Mumbai, India or just "India"')
    .setMaxLength(100)
    .setRequired(false);
  if (prefill.location) location.setValue(prefill.location);

  modal.addComponents(
    new ActionRowBuilder().addComponents(displayName),
    new ActionRowBuilder().addComponents(age),
    new ActionRowBuilder().addComponents(location),
    new ActionRowBuilder().addComponents(howFound),
    new ActionRowBuilder().addComponents(aboutYou),
  );

  return modal;
}

/**
 * Kinks & Hard Limits modal — skippable Part 2
 * Both fields optional — user can submit blank
 */
function buildKinksModal(guildId, userId, prefill = {}) {
  const modal = new ModalBuilder()
    .setCustomId(`verif:modal:kinks:${guildId}:${userId}`)
    .setTitle('Kinks & Hard Limits (Optional)');

  const kinks = new TextInputBuilder()
    .setCustomId('kinks')
    .setLabel('Your kinks (optional)')
    .setStyle(TextInputStyle.Paragraph)
    .setPlaceholder('List any kinks you have... leave blank to skip')
    .setMaxLength(500)
    .setRequired(false);
  if (prefill.kinks) kinks.setValue(prefill.kinks);

  const hardLimits = new TextInputBuilder()
    .setCustomId('hardLimits')
    .setLabel('Your hard limits (optional)')
    .setStyle(TextInputStyle.Paragraph)
    .setPlaceholder('Things you absolutely do not engage with... leave blank to skip')
    .setMaxLength(500)
    .setRequired(false);
  if (prefill.hardLimits) hardLimits.setValue(prefill.hardLimits);

  modal.addComponents(
    new ActionRowBuilder().addComponents(kinks),
    new ActionRowBuilder().addComponents(hardLimits),
  );

  return modal;
}

/**
 * Kinks step buttons — skippable optional form after intro submission
 */
function buildKinksStepButtons(guildId, userId) {
  const add = new ButtonBuilder()
    .setCustomId(`verif:kinks:open:${guildId}:${userId}`)
    .setLabel('➕ Add Kinks & Limits')
    .setStyle(ButtonStyle.Secondary);

  const skip = new ButtonBuilder()
    .setCustomId(`verif:kinks:skip:${guildId}:${userId}`)
    .setLabel('⏩ Skip & Submit')
    .setStyle(ButtonStyle.Primary);

  return new ActionRowBuilder().addComponents(add, skip);
}

/**
 * Mod queue buttons — disabled state (shown immediately on approve click to prevent double-click)
 */
function buildModQueueButtonsDisabled(guildId, userId) {
  const approve = new ButtonBuilder()
    .setCustomId(`verif:mod:approve:${guildId}:${userId}`)
    .setLabel('⏳ Approving...')
    .setStyle(ButtonStyle.Success)
    .setDisabled(true);

  const reject = new ButtonBuilder()
    .setCustomId(`verif:mod:reject:${guildId}:${userId}`)
    .setLabel('❌ Reject')
    .setStyle(ButtonStyle.Danger)
    .setDisabled(true);

  const viewProfile = new ButtonBuilder()
    .setURL(`https://discord.com/users/${userId}`)
    .setLabel('🔎 View Profile')
    .setStyle(ButtonStyle.Link);

  return new ActionRowBuilder().addComponents(approve, reject, viewProfile);
}

/**
 * Rejection reason modal — mod "Reject" click karne ke baad reason type karta hai
 */
function buildRejectReasonModal(guildId, userId) {
  const modal = new ModalBuilder()
    .setCustomId(`verif:mod:rejectReason:${guildId}:${userId}`)
    .setTitle('Rejection Reason');

  const reason = new TextInputBuilder()
    .setCustomId('reason')
    .setLabel('Why is this intro being rejected?')
    .setStyle(TextInputStyle.Paragraph)
    .setPlaceholder('This message will be sent to the user so they know what to fix...')
    .setMinLength(10)
    .setMaxLength(500)
    .setRequired(true);

  modal.addComponents(new ActionRowBuilder().addComponents(reason));
  return modal;
}

/**
 * Reject modal with a preset dropdown + free-text note. Same customId as the plain modal, so the
 * submit handler is shared; it tells them apart by which fields came back.
 */
function buildRejectPresetModal(guildId, userId) {
  const preset = new StringSelectMenuBuilder()
    .setCustomId('preset')
    .setPlaceholder('Pick the main problem...')
    .addOptions(REJECTION_PRESETS.map(p =>
      new StringSelectMenuOptionBuilder().setValue(p.code).setLabel(p.label)
    ));

  const note = new TextInputBuilder()
    .setCustomId('note')
    .setStyle(TextInputStyle.Paragraph)
    .setPlaceholder('This message is sent to the member so they know what to fix...')
    .setMaxLength(500)
    .setRequired(false);

  return new ModalBuilder()
    .setCustomId(`verif:mod:rejectReason:${guildId}:${userId}`)
    .setTitle('Reject Submission')
    .addLabelComponents(
      new LabelBuilder().setLabel('Main reason').setStringSelectMenuComponent(preset),
      new LabelBuilder()
        .setLabel('Message to the member')
        .setDescription('Required for “Other” (min 10 characters). Optional otherwise.')
        .setTextInputComponent(note),
    );
}

/**
 * Mod panel components — returns array of 2 rows:
 *   Row 1: Refresh | Notifications | Settings | Rejections
 *   Row 2: Time range select menu
 */
function buildModPanelComponents(guildId) {
  const row1 = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`verif:panel:refresh:${guildId}`)
      .setLabel('🔄 Refresh')
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId(`verif:panel:notify:${guildId}`)
      .setLabel('🔔 Notifications')
      .setStyle(ButtonStyle.Primary),
    new ButtonBuilder()
      .setCustomId(`verif:panel:settings:${guildId}`)
      .setLabel('🔧 Automation')
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId(`verif:panel:rejections:${guildId}`)
      .setLabel('📊 Rejections')
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId(`verif:panel:members:${guildId}`)
      .setLabel('📋 Members')
      .setStyle(ButtonStyle.Secondary),
  );

  const row2 = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`verif:panel:notifyall:${guildId}`)
      .setLabel('📢 Notify Unverified')
      .setStyle(ButtonStyle.Danger),
    new ButtonBuilder()
      .setCustomId(`verif:panel:cleanupleft:${guildId}`)
      .setLabel('🧹 Cleanup Left Members')
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId(`verif:panel:fix-desync:${guildId}`)
      .setLabel('🔧 Fix Desynced Verified')
      .setStyle(ButtonStyle.Secondary),
    // Appended last so the positions of the existing bulk-action buttons don't shift under mods' muscle memory
    new ButtonBuilder()
      .setCustomId(`verif:panel:search:${guildId}`)
      .setLabel('🔎 Search')
      .setStyle(ButtonStyle.Primary),
    new ButtonBuilder()
      .setCustomId(`verif:panel:rolecheck:${guildId}`)
      .setLabel('🩹 Role Check')
      .setStyle(ButtonStyle.Secondary),
  );

  const row3 = new ActionRowBuilder().addComponents(
    new StringSelectMenuBuilder()
      .setCustomId(`verif:panel:timerange:${guildId}`)
      .setPlaceholder('📅 Stats time range...')
      .addOptions(
        new StringSelectMenuOptionBuilder().setValue('7').setLabel('Last 7 Days').setEmoji('📅'),
        new StringSelectMenuOptionBuilder().setValue('30').setLabel('Last 30 Days').setEmoji('📆'),
        new StringSelectMenuOptionBuilder().setValue('0').setLabel('All Time').setEmoji('♾️'),
      ),
  );

  // Own row so the theme button never moves the buttons mods already know
  const theme = themeState.get(guildId);
  const themeOn = theme.status !== themeState.STATUS.OFF;
  const row4 = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`verif:panel:theme:${guildId}`)
      .setLabel(themeOn ? '🎄 Christmas Theme: ON' : '🎄 Christmas Theme')
      .setStyle(themeOn ? ButtonStyle.Success : ButtonStyle.Secondary),
  );

  return [row1, row2, row3, row4];
}

/**
 * Verification settings toggle buttons — ephemeral settings panel (returns an array of rows)
 * customId prefix: verif:panel:stg-{action}:{guildId}
 */
function buildVerifSettingsComponents(guildId, settings) {
  const s = settings || {};

  const toggleReminder = new ButtonBuilder()
    .setCustomId(`verif:panel:stg-reminder:${guildId}`)
    .setLabel(s.reminderEnabled ? '⏰ Reminder: ON' : '⏰ Reminder: OFF')
    .setStyle(s.reminderEnabled ? ButtonStyle.Success : ButtonStyle.Secondary);

  const toggleKick = new ButtonBuilder()
    .setCustomId(`verif:panel:stg-kick:${guildId}`)
    .setLabel(s.autoKickEnabled ? '🚪 Auto-Kick: ON' : '🚪 Auto-Kick: OFF')
    .setStyle(s.autoKickEnabled ? ButtonStyle.Success : ButtonStyle.Secondary);

  const toggleInvite = new ButtonBuilder()
    .setCustomId(`verif:panel:stg-invite:${guildId}`)
    .setLabel(s.kickInviteEnabled ? '🔗 Invite: ON' : '🔗 Invite: OFF')
    .setStyle(s.kickInviteEnabled ? ButtonStyle.Success : ButtonStyle.Secondary)
    .setDisabled(!s.autoKickEnabled);

  const editBtn = new ButtonBuilder()
    .setCustomId(`verif:panel:stg-edit:${guildId}`)
    .setLabel('✏️ Edit Settings')
    .setStyle(ButtonStyle.Primary);

  const modsRoleBtn = new ButtonBuilder()
    .setCustomId(`verif:panel:stg-mods-role:${guildId}`)
    .setLabel(s.modsRoleId ? '👮 Mods Role: ✅' : '👮 Set Mods Role')
    .setStyle(ButtonStyle.Secondary);

  const buttonsOn = areReminderButtonsEnabled(s);
  const toggleDmButtons = new ButtonBuilder()
    .setCustomId(`verif:panel:stg-dm-buttons:${guildId}`)
    .setLabel(buttonsOn ? '🔕 Stop/Snooze in DM: ON' : '🔕 Stop/Snooze in DM: OFF')
    .setStyle(buttonsOn ? ButtonStyle.Success : ButtonStyle.Secondary);

  const previewBtn = new ButtonBuilder()
    .setCustomId(`verif:panel:stg-preview:${guildId}`)
    .setLabel('👁️ Preview Reminder')
    .setStyle(ButtonStyle.Secondary);

  const editMsgBtn = new ButtonBuilder()
    .setCustomId(`verif:panel:stg-edit-msg:${guildId}`)
    .setLabel('📝 Edit Reminder Message')
    .setStyle(ButtonStyle.Primary);

  const rejectedBtn = new ButtonBuilder()
    .setCustomId(`verif:panel:stg-rejected:${guildId}`)
    .setLabel('🗃️ Rejected-Member Settings')
    .setStyle(ButtonStyle.Secondary);

  // Discord allows max 5 buttons per row
  return [
    new ActionRowBuilder().addComponents(toggleReminder, toggleKick, toggleInvite, editBtn, modsRoleBtn),
    new ActionRowBuilder().addComponents(toggleDmButtons, previewBtn, editMsgBtn, rejectedBtn),
  ];
}

/**
 * Reminder DM ke neeche member ke liye buttons (exactly 5 = one row)
 * customId: verif:remind:{action}:{guildId}[:{days}]  (userId = whoever clicks, DM is private)
 */
function buildReminderDMButtons(guildId, { disabled = false } = {}) {
  const snoozeButtons = SNOOZE_PRESET_DAYS.map(days =>
    new ButtonBuilder()
      .setCustomId(`verif:remind:snooze:${guildId}:${days}`)
      .setLabel(`Snooze ${days} day${days === 1 ? '' : 's'}`)
      .setEmoji('😴')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(disabled),
  );
  return new ActionRowBuilder().addComponents(
    ...snoozeButtons,
    new ButtonBuilder()
      .setCustomId(`verif:remind:snoozecustom:${guildId}`)
      .setLabel('Snooze custom…')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(disabled),
    new ButtonBuilder()
      .setCustomId(`verif:remind:stop:${guildId}`)
      .setLabel('Stop reminders')
      .setEmoji('🔕')
      .setStyle(ButtonStyle.Danger)
      .setDisabled(disabled),
  );
}

/**
 * Reminder message editor — mod panel. Blank fields = default text.
 * customId: verif:modal:reminderMsg:{guildId}
 */
function buildReminderMessageModal(guildId, currentSettings, defaults) {
  const s = currentSettings || {};
  const title = new TextInputBuilder()
    .setCustomId('reminderTitle')
    .setLabel('Title (blank = default)')
    .setStyle(TextInputStyle.Short)
    .setValue((s.reminderTitle?.trim() || defaults.title).slice(0, 100))
    .setMaxLength(100)
    .setRequired(false);

  const message = new TextInputBuilder()
    .setCustomId('reminderMessage')
    .setLabel('Message — {server} = server name')
    .setStyle(TextInputStyle.Paragraph)
    .setValue((s.reminderMessage?.trim() || defaults.message).slice(0, 1500))
    .setMaxLength(1500)
    .setRequired(false);

  return new ModalBuilder()
    .setCustomId(`verif:modal:reminderMsg:${guildId}`)
    .setTitle('Edit Reminder Message')
    .addComponents(
      new ActionRowBuilder().addComponents(title),
      new ActionRowBuilder().addComponents(message),
    );
}

/**
 * Custom snooze modal — member apne days type karta hai
 * customId: verif:modal:snooze:{guildId}
 */
function buildSnoozeModal(guildId) {
  const days = new TextInputBuilder()
    .setCustomId('days')
    .setLabel(`Snooze reminders for how many days? (1-${MAX_SNOOZE_DAYS})`)
    .setStyle(TextInputStyle.Short)
    .setPlaceholder('e.g. 10')
    .setMinLength(1)
    .setMaxLength(2)
    .setRequired(true);
  return new ModalBuilder()
    .setCustomId(`verif:modal:snooze:${guildId}`)
    .setTitle('Snooze reminders')
    .addComponents(new ActionRowBuilder().addComponents(days));
}

/**
 * Verification settings modal — edit reminder hours, reminder stop days, kick hours, invite link
 */
function buildVerifSettingsModal(guildId, currentSettings) {
  const s = currentSettings || {};
  const modal = new ModalBuilder()
    .setCustomId(`verif:modal:verifSettings:${guildId}`)
    .setTitle('Verification Settings');

  const reminderHours = new TextInputBuilder()
    .setCustomId('reminderHours')
    .setLabel('Send reminder after how many hours?')
    .setStyle(TextInputStyle.Short)
    .setPlaceholder('e.g. 12')
    .setValue(String(s.reminderHours ?? 12))
    .setMinLength(1)
    .setMaxLength(3)
    .setRequired(true);

  const autoKickHours = new TextInputBuilder()
    .setCustomId('autoKickHours')
    .setLabel('Auto-kick after how many hours?')
    .setStyle(TextInputStyle.Short)
    .setPlaceholder('e.g. 24')
    .setValue(String(s.autoKickHours ?? 24))
    .setMinLength(1)
    .setMaxLength(3)
    .setRequired(true);

  const reminderStopDays = new TextInputBuilder()
    .setCustomId('reminderStopDays')
    .setLabel('Stop reminders after how many days? (0=never)')
    .setStyle(TextInputStyle.Short)
    .setPlaceholder('e.g. 7 — counted from when the member joined, 0 = never stop')
    .setValue(String(getReminderStopDays(s)))
    .setMinLength(1)
    .setMaxLength(3)
    .setRequired(true);

  const inviteLink = new TextInputBuilder()
    .setCustomId('inviteLink')
    .setLabel('Server invite link (kick + leave DMs)')
    .setStyle(TextInputStyle.Short)
    .setPlaceholder('https://discord.gg/xxxxx  — leave blank to clear')
    .setValue(s.kickInviteLink || '')
    .setMaxLength(150)
    .setRequired(false);

  modal.addComponents(
    new ActionRowBuilder().addComponents(reminderHours),
    new ActionRowBuilder().addComponents(reminderStopDays),
    new ActionRowBuilder().addComponents(autoKickHours),
    new ActionRowBuilder().addComponents(inviteLink),
  );

  return modal;
}

/**
 * Rejected-member settings (retention + reminder). Its own modal because the main settings modal
 * already uses Discord's maximum of 5 inputs — and 6 would only fail at click time, not in tests.
 */
function buildRejectionSettingsModal(guildId, currentSettings) {
  const s = currentSettings || {};

  const rejectionRetentionDays = new TextInputBuilder()
    .setCustomId('rejectionRetentionDays')
    .setLabel('Delete rejected data after (days, 0=never)')
    .setStyle(TextInputStyle.Short)
    .setPlaceholder('0 = keep forever (default)')
    .setValue(String(s.rejectionRetentionDays ?? 0))
    .setMinLength(1)
    .setMaxLength(4)
    .setRequired(true);

  const rejectionReminderDays = new TextInputBuilder()
    .setCustomId('rejectionReminderDays')
    .setLabel('Remind rejected members after (days, 0=off)')
    .setStyle(TextInputStyle.Short)
    .setPlaceholder('0 = off (default)')
    .setValue(String(s.rejectionReminderDays ?? 0))
    .setMinLength(1)
    .setMaxLength(2)
    .setRequired(true);

  return new ModalBuilder()
    .setCustomId(`verif:modal:rejectionSettings:${guildId}`)
    .setTitle('Rejected-Member Settings')
    .addComponents(
      new ActionRowBuilder().addComponents(rejectionRetentionDays),
      new ActionRowBuilder().addComponents(rejectionReminderDays),
    );
}

function buildModsRoleSelectComponents(guildId) {
  return [
    new ActionRowBuilder().addComponents(
      new RoleSelectMenuBuilder()
        .setCustomId(`verif:panel:mods-role-sel:${guildId}`)
        .setPlaceholder('Select the mods role...')
        .setMinValues(1)
        .setMaxValues(1),
    ),
  ];
}

/**
 * Notification toggle button — ephemeral message mein dikhta hai
 * customId: verif:panel:notify-toggle:{guildId}
 */
function buildNotifyToggleButton(guildId, isCurrentlyOn) {
  const btn = new ButtonBuilder()
    .setCustomId(`verif:panel:notify-toggle:${guildId}`)
    .setLabel(isCurrentlyOn ? '🔕 Turn OFF Notifications' : '🔔 Turn ON Notifications')
    .setStyle(isCurrentlyOn ? ButtonStyle.Danger : ButtonStyle.Success);

  return new ActionRowBuilder().addComponents(btn);
}

/**
 * Intro channel buttons — posted below the public intro embed after approval
 * Only a View Profile link — no interactive buttons needed here
 */
function buildIntroChannelButtons(userId) {
  const viewProfile = new ButtonBuilder()
    .setURL(`https://discord.com/users/${userId}`)
    .setLabel('🔎 View Profile')
    .setStyle(ButtonStyle.Link);

  return new ActionRowBuilder().addComponents(viewProfile);
}

/**
 * Edit menu buttons — user selects which section to edit
 * Row 1: Edit Profile | Edit Kinks | Edit Content Pref
 * Row 2: Edit Roles (conditional) | Submit
 */
function buildEditMenuButtons(guildId, userId, config) {
  const row1 = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`verif:edit:profile:${guildId}:${userId}`)
      .setLabel('✏️ Edit Profile')
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId(`verif:edit:kinks:${guildId}:${userId}`)
      .setLabel('🔞 Edit Kinks & Limits')
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId(`verif:edit:content:${guildId}:${userId}`)
      .setLabel('🎭 Edit Content Pref')
      .setStyle(ButtonStyle.Secondary),
  );

  const row2Buttons = [];
  if (config?.settings?.requireRoleSelection && config.roleCategories?.length > 0) {
    row2Buttons.push(
      new ButtonBuilder()
        .setCustomId(`verif:edit:roles:${guildId}:${userId}`)
        .setLabel('🏷️ Edit Roles')
        .setStyle(ButtonStyle.Secondary),
    );
  }
  row2Buttons.push(
    new ButtonBuilder()
      .setCustomId(`verif:edit:submit:${guildId}:${userId}`)
      .setLabel('✅ Submit Intro')
      .setStyle(ButtonStyle.Success),
  );

  return [row1, new ActionRowBuilder().addComponents(...row2Buttons)];
}

/**
 * Role category picker — multi-select so user picks only the categories they want to edit
 * customId: verif:editrolespick:{guildId}:{userId}
 */
function buildRoleCategoryPickerMenu(config, guildId, userId) {
  const options = config.roleCategories.map((cat, index) =>
    new StringSelectMenuOptionBuilder()
      .setValue(String(index))
      .setLabel(cat.name)
      .setEmoji(cat.emoji || '🏷️'),
  );

  const menu = new StringSelectMenuBuilder()
    .setCustomId(`verif:editrolespick:${guildId}:${userId}`)
    .setPlaceholder('Select categories to edit...')
    .addOptions(options)
    .setMinValues(1)
    .setMaxValues(options.length);

  return [new ActionRowBuilder().addComponents(menu)];
}

/**
 * "← Back to Edit Menu" button — content pref selection ke baad wapas jaane ke liye
 */
/**
 * Under the "nothing has changed" warning: back to the edit menu (existing `back` action) or send as-is
 */
function buildNoChangeWarningButtons(guildId, userId) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`verif:edit:back:${guildId}:${userId}`)
      .setLabel('✏️ Go Back & Edit')
      .setStyle(ButtonStyle.Primary),
    new ButtonBuilder()
      .setCustomId(`verif:edit:submitanyway:${guildId}:${userId}`)
      .setLabel('📨 Submit Anyway')
      .setStyle(ButtonStyle.Secondary),
  );
}

function buildEditBackButton(guildId, userId) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`verif:edit:back:${guildId}:${userId}`)
      .setLabel('← Back to Edit Menu')
      .setStyle(ButtonStyle.Secondary),
  );
}

/**
 * Role category navigation buttons in edit mode
 * "Keep & Continue →" — selection same rakhke aage badhne ke liye (Discord menu tab fire nahi karta jab selection na badle)
 * "← Back to Edit Menu" — kisi bhi stage pe edit menu pe wapas
 * customId: verif:keepcat:{categoryIndex}:{guildId}:{userId}
 */
function buildEditRoleButtons(guildId, userId, categoryIndex) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`verif:keepcat:${categoryIndex}:${guildId}:${userId}`)
      .setLabel('Keep & Continue →')
      .setStyle(ButtonStyle.Primary),
    new ButtonBuilder()
      .setCustomId(`verif:edit:back:${guildId}:${userId}`)
      .setLabel('← Back to Edit Menu')
      .setStyle(ButtonStyle.Secondary),
  );
}

/**
 * Edit config modal — welcome title/desc + rules title/text
 * Pre-filled with current values from in-memory config
 */
function buildEditConfigModal(guildId, config) {
  const m = config?.messages || {};
  const modal = new ModalBuilder()
    .setCustomId(`verif:modal:editConfig:${guildId}`)
    .setTitle('Edit Server Config');

  modal.addComponents(
    new ActionRowBuilder().addComponents(
      new TextInputBuilder()
        .setCustomId('welcomeTitle')
        .setLabel('Welcome Title')
        .setStyle(TextInputStyle.Short)
        .setValue((m.welcomeTitle || '').slice(0, 100))
        .setMaxLength(100)
        .setRequired(true),
    ),
    new ActionRowBuilder().addComponents(
      new TextInputBuilder()
        .setCustomId('welcomeDescription')
        .setLabel('Welcome Description')
        .setStyle(TextInputStyle.Paragraph)
        .setValue((m.welcomeDescription || '').slice(0, 1000))
        .setMaxLength(1000)
        .setRequired(true),
    ),
    new ActionRowBuilder().addComponents(
      new TextInputBuilder()
        .setCustomId('rulesTitle')
        .setLabel('Rules Title')
        .setStyle(TextInputStyle.Short)
        .setValue((m.rulesTitle || '').slice(0, 100))
        .setMaxLength(100)
        .setRequired(true),
    ),
    new ActionRowBuilder().addComponents(
      new TextInputBuilder()
        .setCustomId('rulesText')
        .setLabel('Rules Text')
        .setStyle(TextInputStyle.Paragraph)
        .setValue((m.rulesText || '').slice(0, 1000))
        .setMaxLength(1000)
        .setRequired(true),
    ),
  );

  return modal;
}

module.exports = {
  buildBeginButton,
  buildPersistentVerifyButton,
  buildRestartVerifyButton,
  buildRulesButtons,
  buildRoleSelectMenu,
  buildContentPrefButtons,
  buildOpenIntroButton,
  buildModQueueButtons,
  buildModQueueButtonsDisabled,
  buildIntroChannelButtons,
  buildIntroModal,
  buildKinksModal,
  buildKinksStepButtons,
  buildRejectReasonModal,
  buildRejectPresetModal,
  buildNoChangeWarningButtons,
  buildRejectionHistorySelect,
  buildModPanelComponents,
  buildNotifyToggleButton,
  buildVerifSettingsComponents,
  buildReminderDMButtons,
  buildSnoozeModal,
  buildReminderMessageModal,
  buildVerifSettingsModal,
  buildRejectionSettingsModal,
  buildEditMenuButtons,
  buildRoleCategoryPickerMenu,
  buildEditBackButton,
  buildEditRoleButtons,
  buildEditConfigModal,
  buildModsRoleSelectComponents,
};
