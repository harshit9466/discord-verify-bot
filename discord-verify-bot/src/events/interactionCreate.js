// ============================================================
// INTERACTION CREATE — Central router for ALL interactions
// ============================================================

const { MessageFlags, PermissionFlagsBits } = require('discord.js');
const logger = require('../utils/logger');
const { getGuildConfig, saveGuildConfig, applyConfigOverrides } = require('../config/configManager');
const { getState, initState, updateState, markApproved, markRejected, markLeft, STEPS } = require('../utils/stateManager');
const embeds      = require('../utils/embeds');
const components  = require('../utils/components');
const memberRepo  = require('../db/memberRepository');
const eventRepo   = require('../db/eventRepository');
const modSubRepo    = require('../db/modSubscriberRepository');
const statsRepo     = require('../db/statsRepository');
const settingsRepo  = require('../db/settingsRepository');
const { parseReminderStopDays, areReminderButtonsEnabled, parseSnoozeDays } = require('../utils/reminderWindow');
const rejectionRepo = require('../db/rejectionRepository');
const reviewLog     = require('../review/reviewLogHandlers');
const roleCheck     = require('../roleCheck/roleCheckHandlers');
const joinStats     = require('../joinStats/joinStatsHandlers');
const joinSourceRepo = require('../db/joinSourceRepository');
const { classifyHowFound } = require('../utils/howFoundClassifier');
const theme         = require('../theme/themeHandlers');
const { isModerator } = require('../utils/permissions');
const { withReviewLock } = require('../db/reviewLock');
const reviewRepo = require('../db/reviewLogRepository');
const { getPreset, composeReason } = require('../utils/rejectionPresets');
const { REMINDER_WINDOW_DAYS } = require('../utils/rejectionReminder');

const MAX_RETENTION_DAYS = 3650;
const MAX_REMINDER_DAYS  = 90;
const MIN_OTHER_REASON   = 10;

const STALE_REQUEST_MESSAGE = '⚠️ This request is no longer active — it was already approved or rejected, the member edited and resubmitted, or they left the server.';
const BUSY_REQUEST_MESSAGE  = '⏳ Another moderator is handling this request right now — check the queue in a moment.';
const NO_SUBMISSION_MESSAGE = '⚠️ This card has no saved submission behind it (it predates submission tracking), so approving would assign the wrong roles. Reject it so the member resubmits.';

module.exports = {
  name: 'interactionCreate',

  async execute(interaction) {
    if (interaction.isChatInputCommand()) {
      await handleSlashCommand(interaction).catch(err => {
        logger.error(`Slash command error [/${interaction.commandName}]:`, { error: err.message });
      });
      return;
    }

    if (!interaction.customId?.startsWith('verif:')) return;

    try {
      const parts = interaction.customId.split(':');

      if      (interaction.isButton())            await handleButton(interaction, parts);
      else if (interaction.isStringSelectMenu())  await handleSelectMenu(interaction, parts);
      else if (interaction.isRoleSelectMenu())    await handleRoleSelectMenu(interaction, parts);
      else if (interaction.isModalSubmit())       await handleModalSubmit(interaction, parts);

    } catch (err) {
      logger.error(`Error in interactionCreate for ${interaction.customId}:`, { error: err.message, stack: err.stack });

      const errEmbed = embeds.buildErrorEmbed('Kuch galat hua. Please ek mod ko ping karo.');
      try {
        if (interaction.replied || interaction.deferred) {
          await interaction.followUp({ embeds: [errEmbed], flags: MessageFlags.Ephemeral });
        } else {
          await interaction.reply({ embeds: [errEmbed], flags: MessageFlags.Ephemeral });
        }
      } catch (_) {}
    }
  },
};

async function handleButton(interaction, parts) {
  const action = parts[1];
  if      (action === 'begin')   await step_begin(interaction, parts);
  else if (action === 'restart') await step_restart(interaction, parts);
  else if (action === 'rules')   await step_rules(interaction, parts);
  else if (action === 'content') await step_content(interaction, parts);
  else if (action === 'intro')   await step_openIntroModal(interaction, parts);
  else if (action === 'kinks')   await step_kinks(interaction, parts);
  else if (action === 'edit')    await step_edit(interaction, parts);
  else if (action === 'keepcat') await step_keepCategory(interaction, parts);
  else if (action === 'mod')     await mod_action(interaction, parts);
  else if (action === 'panel')   await panel_action(interaction, parts);
  else if (action === 'rl')      await reviewLog.handleButton(interaction, parts);
  else if (action === 'rc')      await roleCheck.handleButton(interaction, parts);
  else if (action === 'th')      await theme.handleButton(interaction, parts);
  else if (action === 'remind')  await remind_action(interaction, parts);
}

async function handleSelectMenu(interaction, parts) {
  if      (parts[1] === 'select')        await step_roleSelect(interaction, parts);
  else if (parts[1] === 'editrolespick') await step_editRolesPick(interaction, parts);
  else if (parts[1] === 'panel')         await panel_action(interaction, parts);
  else if (parts[1] === 'mod' && parts[2] === 'histview') await mod_historyView(interaction, parts);
  else if (parts[1] === 'rl')            await reviewLog.handleSelect(interaction, parts);
  else if (parts[1] === 'rc')            await roleCheck.handleSelect(interaction, parts);
  else if (parts[1] === 'th')            await theme.handleSelect(interaction, parts);
}

async function handleRoleSelectMenu(interaction, parts) {
  if (parts[1] === 'panel') await panel_action(interaction, parts);
}

async function handleModalSubmit(interaction, parts) {
  if      (parts[1] === 'modal' && parts[2] === 'intro')         await step_introSubmit(interaction, parts);
  else if (parts[1] === 'modal' && parts[2] === 'kinks')         await step_kinksSubmit(interaction, parts);
  else if (parts[1] === 'mod'   && parts[2] === 'rejectReason')  await withModLock(interaction, parts[3], parts[4], () => mod_rejectReason(interaction, parts));
  else if (parts[1] === 'modal' && parts[2] === 'verifSettings') await modal_saveVerifSettings(interaction, parts);
  else if (parts[1] === 'modal' && parts[2] === 'editConfig')    await modal_saveConfig(interaction, parts);
  else if (parts[1] === 'rl')                                    await reviewLog.handleModal(interaction, parts);
  else if (parts[1] === 'modal' && parts[2] === 'snooze')        await remind_snoozeSubmit(interaction, parts);
  else if (parts[1] === 'modal' && parts[2] === 'reminderMsg')   await modal_saveReminderMessage(interaction, parts);
  else if (parts[1] === 'modal' && parts[2] === 'rejectionSettings') await modal_saveRejectionSettings(interaction, parts);
}

// ============================================================
// STEP 0: Begin Verification
// ============================================================
async function step_begin(interaction, parts) {
  const guildId = parts[2];
  const userId  = interaction.user.id;

  if (parts.length >= 4 && parts[3] && parts[3] !== userId) {
    return interaction.reply({ content: 'This button is not for you.', flags: MessageFlags.Ephemeral });
  }

  const config = getGuildConfig(guildId);
  if (!config) {
    return interaction.reply({ content: 'Server config not found. Please contact a moderator.', flags: MessageFlags.Ephemeral });
  }

  const state = await getState(guildId, userId);

  if (state?.step === STEPS.PENDING) {
    return interaction.reply({
      embeds: [{
        color: 0xFEE75C,
        title: 'Verification Pending',
        description: 'Your introduction is awaiting mod review. Click Edit & Resubmit to make changes.',
      }],
      components: [components.buildRestartVerifyButton(guildId, userId)],
      flags: MessageFlags.Ephemeral,
    });
  }

  if (interaction.inGuild() && interaction.member) {
    const contentRoleIds = [
      config.roles.travelerRoleId,
      config.roles.initiateRoleId,
      config.roles.nsfwOnlyRoleId,
    ].filter(Boolean);
    const isVerified = contentRoleIds.some(id => interaction.member.roles.cache.has(id));
    if (isVerified) {
      return interaction.reply({ content: 'You are already verified! Welcome.', flags: MessageFlags.Ephemeral });
    }
  }

  const source = await findPrefillSource(guildId, userId);
  if (source) {
    // Already mid-edit: show the menu again with their unsaved changes instead of resetting them
    const current = state?.step === STEPS.EDIT_MENU ? state : await restoreRejectedSubmission(guildId, userId, source);

    if (current.step === STEPS.RULES) {
      return sendStartStep(interaction, {
        embeds:     [embeds.buildRulesEmbed(config), embeds.buildPrefillNoticeEmbed(source, { rulesFirst: true })],
        components: [components.buildRulesButtons(guildId, userId)],
      });
    }
    return sendStartStep(interaction, {
      embeds:     [embeds.buildPrefillNoticeEmbed(source), embeds.buildEditMenuEmbed(current, config)],
      components: components.buildEditMenuButtons(guildId, userId, config),
    });
  }

  await initState(guildId, userId);
  await updateState(guildId, userId, { step: STEPS.RULES });

  await sendStartStep(interaction, {
    embeds:     [embeds.buildRulesEmbed(config)],
    components: [components.buildRulesButtons(guildId, userId)],
  });
}

async function sendStartStep(interaction, payload) {
  if (interaction.inGuild()) {
    await interaction.reply({ ...payload, flags: MessageFlags.Ephemeral });
  } else {
    await interaction.update(payload);
  }
}

// The member's latest rejection, if they are still waiting to resubmit and its answers were archived
// (a retention purge removes them — then they simply start fresh).
async function findPrefillSource(guildId, userId) {
  const dbMember = await memberRepo.findMember(userId, guildId).catch(() => null);
  if (dbMember?.verification_status !== 'REJECTED') return null;

  const rejections = await rejectionRepo.getRejectionsForMember(guildId, userId).catch(() => []);
  const latest = rejections.at(-1);
  return latest?.submission?.intro ? latest : null;
}

// Fresh row (no old card id, no half-finished edit queue) filled with the rejected answers. A rejection
// for ignoring the rules sends them through the rules screen first; anything else lands on the edit menu.
async function restoreRejectedSubmission(guildId, userId, rejection) {
  const answers    = rejection.submission;
  const rulesFirst = rejection.reasonCode === 'rules';

  await initState(guildId, userId);
  return updateState(guildId, userId, {
    step:                  rulesFirst ? STEPS.RULES : STEPS.EDIT_MENU,
    rulesAgreed:           !rulesFirst,
    intro:                 answers.intro,
    contentPreference:     answers.contentPreference ?? null,
    selectedRoles:         answers.selectedRoles ?? {},
    previousIntro:         answers.intro,
    previousSelectedRoles: answers.selectedRoles ?? {},
  });
}

// ============================================================
// STEP 0b: Restart / Edit & Resubmit
// ============================================================
async function step_restart(interaction, parts) {
  const guildId = parts[2];
  const userId  = parts[3];

  if (interaction.user.id !== userId) {
    return interaction.reply({ content: 'This is not your verification.', flags: MessageFlags.Ephemeral });
  }

  const config = getGuildConfig(guildId);
  const state  = await getState(guildId, userId);

  if (state?.modMessageId && config?.channels?.modQueueChannelId) {
    try {
      const guild = interaction.client.guilds.cache.get(guildId);
      const modQueueChannel = guild?.channels.cache.get(config.channels.modQueueChannelId);
      if (modQueueChannel) {
        const modMsg = await modQueueChannel.messages.fetch(state.modMessageId).catch(() => null);
        if (modMsg) await modMsg.delete().catch(() => {});
      }
    } catch (err) {
      logger.warn('Could not delete mod queue message for restart: ' + err.message);
    }
  }

  const previousIntro         = state?.intro          ?? null;
  const previousSelectedRoles = state?.selectedRoles  ?? null;

  // Don't wipe state — preserve intro/roles/contentPref so user only edits what they want
  await updateState(guildId, userId, {
    step:              STEPS.EDIT_MENU,
    editCategoryQueue: null,
    modMessageId:      null,
    ...(previousIntro         ? { previousIntro }         : {}),
    ...(previousSelectedRoles ? { previousSelectedRoles } : {}),
  });

  await interaction.update({
    embeds:     [embeds.buildEditMenuEmbed(state, config)],
    components: components.buildEditMenuButtons(guildId, userId, config),
  });
}

// ============================================================
// EDIT MENU: Selective field editing for pending submissions
// ============================================================
async function step_edit(interaction, parts) {
  const sub     = parts[2];
  const guildId = parts[3];
  const userId  = parts[4];

  if (interaction.user.id !== userId) {
    return interaction.reply({ content: 'This is not your verification.', flags: MessageFlags.Ephemeral });
  }

  const config = getGuildConfig(guildId);
  const state  = await getState(guildId, userId);
  if (!state) {
    return interaction.reply({ content: 'Session expired. Please click the verification button again.', flags: MessageFlags.Ephemeral });
  }

  if (sub === 'profile') {
    await interaction.showModal(components.buildIntroModal(guildId, userId, state.intro ?? {}));

  } else if (sub === 'kinks') {
    await interaction.showModal(components.buildKinksModal(guildId, userId, {
      kinks:      state.intro?.kinks      ?? '',
      hardLimits: state.intro?.hardLimits ?? '',
    }));

  } else if (sub === 'content') {
    await interaction.update({
      embeds: [embeds.buildContentPrefEmbed(config)],
      components: [
        components.buildContentPrefButtons(guildId, userId, config.settings.nsfwEnabled),
        components.buildEditBackButton(guildId, userId),
      ],
    });

  } else if (sub === 'roles') {
    await interaction.update({
      embeds: [{
        color:       0x5865F2,
        title:       '🏷️ Select Role Categories to Edit',
        description: 'Choose which categories you\'d like to update. You can select multiple at once.',
      }],
      components: [
        ...components.buildRoleCategoryPickerMenu(config, guildId, userId),
        components.buildEditBackButton(guildId, userId),
      ],
    });

  } else if (sub === 'back') {
    await interaction.update({
      embeds:     [embeds.buildEditMenuEmbed(state, config)],
      components: components.buildEditMenuButtons(guildId, userId, config),
    });

  } else if (sub === 'submit' || sub === 'submitanyway') {
    // Resubmitting exactly what was rejected almost always gets rejected again — say so before it goes in
    const unchanged = sub === 'submit' ? await findUnchangedRejection(guildId, userId, state, config) : null;
    if (unchanged) {
      return interaction.update({
        embeds:     [embeds.buildNoChangeWarningEmbed(unchanged)],
        components: [components.buildNoChangeWarningButtons(guildId, userId)],
      });
    }

    const updatedState = await updateState(guildId, userId, { step: STEPS.PENDING });
    await interaction.update({ embeds: [embeds.buildPendingEmbed()], components: [] });
    await postToModQueue(interaction, guildId, userId, updatedState);
  }
}

// The member's latest rejection, but only when their answers still match it exactly.
// This is a courtesy nudge, so any failure here must never stand between a member and Submit.
async function findUnchangedRejection(guildId, userId, state, config) {
  try {
    const rejection = await findPrefillSource(guildId, userId);
    if (!rejection) return null;

    const changes = embeds.diffSubmissions(rejection.submission, {
      intro:             state.intro,
      contentPreference: state.contentPreference,
      selectedRoles:     state.selectedRoles,
    }, config);
    return changes.length === 0 ? rejection : null;
  } catch (err) {
    logger.warn(`No-change check skipped for ${userId}: ${err.message}`);
    return null;
  }
}

// ============================================================
// EDIT ROLES PICK: User ne category picker se categories select kiye
// ============================================================
async function step_editRolesPick(interaction, parts) {
  const guildId = parts[2];
  const userId  = parts[3];

  if (interaction.user.id !== userId) {
    return interaction.reply({ content: 'This is not your verification.', flags: MessageFlags.Ephemeral });
  }

  const config = getGuildConfig(guildId);
  const state  = await getState(guildId, userId);
  if (!state) {
    return interaction.reply({ content: 'Session expired. Please click the verification button again.', flags: MessageFlags.Ephemeral });
  }

  // Sort selected indices to walk them in order (0 → 1 → 2 ...)
  const queue = interaction.values.map(Number).sort((a, b) => a - b);
  await updateState(guildId, userId, { editCategoryQueue: queue });

  const firstIndex = queue[0];
  const currentSelections = state.selectedRoles?.[firstIndex] ?? [];

  return interaction.update({
    embeds:     [embeds.buildRoleSelectionEmbed(config, firstIndex)],
    components: [
      components.buildRoleSelectMenu(config, firstIndex, guildId, userId, currentSelections),
      components.buildEditRoleButtons(guildId, userId, firstIndex),
    ],
  });
}

// ============================================================
// KEEP CATEGORY: Edit mode mein category skip karna (selection unchanged)
// Discord select menu tab event fire nahi karta jab selection na badle —
// isliye yeh button zaroori hai taaki user bina change ke aage badh sake.
// customId: verif:keepcat:{categoryIndex}:{guildId}:{userId}
// ============================================================
async function step_keepCategory(interaction, parts) {
  const categoryIndex = parseInt(parts[2]);
  const guildId = parts[3];
  const userId  = parts[4];

  if (interaction.user.id !== userId) {
    return interaction.reply({ content: 'This is not your verification.', flags: MessageFlags.Ephemeral });
  }

  const config = getGuildConfig(guildId);
  const state  = await getState(guildId, userId);
  if (!state) {
    return interaction.reply({ content: 'Session expired. Please click the verification button again.', flags: MessageFlags.Ephemeral });
  }

  const queue = (state.editCategoryQueue ?? []).filter(i => i !== categoryIndex);

  if (queue.length === 0) {
    await updateState(guildId, userId, { editCategoryQueue: null });
    return interaction.update({
      embeds:     [embeds.buildEditMenuEmbed(state, config)],
      components: components.buildEditMenuButtons(guildId, userId, config),
    });
  }

  await updateState(guildId, userId, { editCategoryQueue: queue });
  const nextIndex = queue[0];
  const nextSelections = state.selectedRoles?.[nextIndex] ?? [];
  return interaction.update({
    embeds:     [embeds.buildRoleSelectionEmbed(config, nextIndex)],
    components: [
      components.buildRoleSelectMenu(config, nextIndex, guildId, userId, nextSelections),
      components.buildEditRoleButtons(guildId, userId, nextIndex),
    ],
  });
}

// ============================================================
// STEP 1: Rules
// ============================================================
async function step_rules(interaction, parts) {
  const subAction = parts[2];
  const guildId   = parts[3];
  const userId    = parts[4];

  if (interaction.user.id !== userId) {
    return interaction.reply({ content: 'This is not your verification.', flags: MessageFlags.Ephemeral });
  }

  let state = await getState(guildId, userId);
  if (!state) state = await initState(guildId, userId);

  const config = getGuildConfig(guildId);

  if (subAction === 'disagree') {
    return interaction.update({
      embeds: [
        embeds.buildRulesEmbed(config),
        embeds.buildErrorEmbed('You must agree to the rules to access this server.'),
      ],
      components: [components.buildRulesButtons(guildId, userId)],
    });
  }

  // Pre-filled from a rejected submission: rules re-accepted, so go back to the saved answers, not the full flow
  if (state.step === STEPS.RULES && state.intro) {
    const menuState = await updateState(guildId, userId, { step: STEPS.EDIT_MENU, rulesAgreed: true });
    return interaction.update({
      embeds:     [embeds.buildEditMenuEmbed(menuState, config)],
      components: components.buildEditMenuButtons(guildId, userId, config),
    });
  }

  await updateState(guildId, userId, { step: STEPS.ROLES, rulesAgreed: true });

  if (config.settings.requireRoleSelection && config.roleCategories?.length > 0) {
    return interaction.update({
      embeds:     [embeds.buildRoleSelectionEmbed(config, 0)],
      components: [components.buildRoleSelectMenu(config, 0, guildId, userId)],
    });
  }

  await showContentPreference(interaction, guildId, userId, config);
}

// ============================================================
// STEP 2: Role Selection
// ============================================================
async function step_roleSelect(interaction, parts) {
  const categoryIndex = parseInt(parts[2]);
  const guildId       = parts[3];
  const userId        = parts[4];

  if (interaction.user.id !== userId) {
    return interaction.reply({ content: 'This is not your verification.', flags: MessageFlags.Ephemeral });
  }

  let state = await getState(guildId, userId);
  if (!state) state = await initState(guildId, userId);

  const config           = getGuildConfig(guildId);
  const updatedSelections = { ...state.selectedRoles, [categoryIndex]: interaction.values };
  await updateState(guildId, userId, { selectedRoles: updatedSelections });

  // Edit mode: navigate via queue, not sequential category order
  if (state.step === STEPS.EDIT_MENU) {
    const queue = (state.editCategoryQueue ?? []).filter(i => i !== categoryIndex);

    if (queue.length === 0) {
      const updatedState = await updateState(guildId, userId, { editCategoryQueue: null });
      return interaction.update({
        embeds:     [embeds.buildEditMenuEmbed(updatedState, config)],
        components: components.buildEditMenuButtons(guildId, userId, config),
      });
    }

    const updatedState = await updateState(guildId, userId, { editCategoryQueue: queue });
    const nextIndex = queue[0];
    const nextSelections = updatedState.selectedRoles?.[nextIndex] ?? [];
    return interaction.update({
      embeds:     [embeds.buildRoleSelectionEmbed(config, nextIndex)],
      components: [
        components.buildRoleSelectMenu(config, nextIndex, guildId, userId, nextSelections),
        components.buildEditRoleButtons(guildId, userId, nextIndex),
      ],
    });
  }

  const isLastCategory = categoryIndex >= config.roleCategories.length - 1;

  if (!isLastCategory) {
    const nextIndex = categoryIndex + 1;
    return interaction.update({
      embeds:     [embeds.buildRoleSelectionEmbed(config, nextIndex)],
      components: [components.buildRoleSelectMenu(config, nextIndex, guildId, userId)],
    });
  }

  await showContentPreference(interaction, guildId, userId, config);
}

// ============================================================
// STEP 3: Content Preference
// ============================================================
async function step_content(interaction, parts) {
  const pref    = parts[2].toUpperCase().replace('-', '_');
  const guildId = parts[3];
  const userId  = parts[4];

  if (interaction.user.id !== userId) {
    return interaction.reply({ content: 'This is not your verification.', flags: MessageFlags.Ephemeral });
  }

  let state = await getState(guildId, userId);
  if (!state) state = await initState(guildId, userId);

  const config = getGuildConfig(guildId);

  if (state.step === STEPS.EDIT_MENU) {
    await updateState(guildId, userId, { contentPreference: pref });
    const updatedState = await getState(guildId, userId);
    return interaction.update({
      embeds:     [embeds.buildEditMenuEmbed(updatedState, config)],
      components: components.buildEditMenuButtons(guildId, userId, config),
    });
  }

  await updateState(guildId, userId, { step: STEPS.INTRO, contentPreference: pref });

  await interaction.update({
    embeds:     [embeds.buildIntroPromptEmbed()],
    components: [components.buildOpenIntroButton(guildId, userId)],
  });
}

// ============================================================
// STEP 4a: Intro Modal Open
// ============================================================
async function step_openIntroModal(interaction, parts) {
  const guildId = parts[3];
  const userId  = parts[4];

  if (interaction.user.id !== userId) {
    return interaction.reply({ content: 'This is not your verification.', flags: MessageFlags.Ephemeral });
  }

  let state = await getState(guildId, userId);
  if (!state) state = await initState(guildId, userId);

  await interaction.showModal(components.buildIntroModal(guildId, userId));
}

// ============================================================
// STEP 4a Submit: Intro Modal
// ============================================================
async function step_introSubmit(interaction, parts) {
  const guildId = parts[3];
  const userId  = parts[4];

  if (interaction.user.id !== userId) {
    return interaction.reply({ content: 'This is not your verification.', flags: MessageFlags.Ephemeral });
  }

  const state = await getState(guildId, userId);
  if (!state) {
    return interaction.reply({ content: 'Session expired. Please click the verification button again.', flags: MessageFlags.Ephemeral });
  }

  const isEditMode = state.step === STEPS.EDIT_MENU;

  const intro = {
    displayName: interaction.fields.getTextInputValue('displayName').trim(),
    age:         interaction.fields.getTextInputValue('age').trim(),
    location:    interaction.fields.getTextInputValue('location')?.trim() || null,
    howFound:    interaction.fields.getTextInputValue('howFound').trim(),
    aboutYou:    interaction.fields.getTextInputValue('aboutYou').trim(),
    // Edit mode: preserve existing kinks — user only edited profile section
    kinks:      isEditMode ? (state.intro?.kinks      ?? null) : null,
    hardLimits: isEditMode ? (state.intro?.hardLimits ?? null) : null,
  };

  const ageNum = parseInt(intro.age);
  if (isNaN(ageNum) || ageNum < 13 || ageNum > 100) {
    return interaction.reply({ content: 'Please enter a valid age between 13 and 100.', flags: MessageFlags.Ephemeral });
  }

  await updateState(guildId, userId, { intro });

  // Feeds /join-stats. Fire-and-forget: a stats failure must never get in the member's way
  joinSourceRepo.setFoundVia(guildId, userId, classifyHowFound(intro.howFound)).catch(err =>
    logger.warn(`found_via save failed for ${userId}: ${err.message}`));

  if (isEditMode) {
    const updatedState = await getState(guildId, userId);
    const config = getGuildConfig(guildId);
    return interaction.update({
      embeds:     [embeds.buildEditMenuEmbed(updatedState, config)],
      components: components.buildEditMenuButtons(guildId, userId, config),
    });
  }

  await interaction.reply({
    embeds:     [embeds.buildKinksStepEmbed()],
    components: [components.buildKinksStepButtons(guildId, userId)],
    flags:      interaction.inGuild() ? MessageFlags.Ephemeral : undefined,
  });
}

// ============================================================
// STEP 4b: Kinks Step
// ============================================================
async function step_kinks(interaction, parts) {
  const sub     = parts[2];
  const guildId = parts[3];
  const userId  = parts[4];

  if (interaction.user.id !== userId) {
    return interaction.reply({ content: 'This is not your verification.', flags: MessageFlags.Ephemeral });
  }

  if (sub === 'open') {
    await interaction.showModal(components.buildKinksModal(guildId, userId));
  } else if (sub === 'skip') {
    const state = await getState(guildId, userId);
    if (!state) {
      return interaction.reply({ content: 'Session expired. Please restart verification.', flags: MessageFlags.Ephemeral });
    }

    const updatedState = await updateState(guildId, userId, { step: STEPS.PENDING });

    await interaction.update({ embeds: [embeds.buildPendingEmbed()], components: [] });
    await postToModQueue(interaction, guildId, userId, updatedState);
  }
}

// ============================================================
// STEP 4b Submit: Kinks Modal
// ============================================================
async function step_kinksSubmit(interaction, parts) {
  const guildId = parts[3];
  const userId  = parts[4];

  if (interaction.user.id !== userId) {
    return interaction.reply({ content: 'This is not your verification.', flags: MessageFlags.Ephemeral });
  }

  const state = await getState(guildId, userId);
  if (!state) {
    return interaction.reply({ content: 'Session expired. Please restart verification.', flags: MessageFlags.Ephemeral });
  }

  const kinks      = interaction.fields.getTextInputValue('kinks')?.trim()      || null;
  const hardLimits = interaction.fields.getTextInputValue('hardLimits')?.trim() || null;
  const updatedIntro = { ...state.intro, kinks, hardLimits };

  const isEditMode = state.step === STEPS.EDIT_MENU;

  if (isEditMode) {
    await updateState(guildId, userId, { intro: updatedIntro });
    const updatedState = await getState(guildId, userId);
    const config = getGuildConfig(guildId);
    return interaction.update({
      embeds:     [embeds.buildEditMenuEmbed(updatedState, config)],
      components: components.buildEditMenuButtons(guildId, userId, config),
    });
  }

  const updatedState = await updateState(guildId, userId, { step: STEPS.PENDING, intro: updatedIntro });

  await interaction.reply({
    embeds:     [embeds.buildPendingEmbed()],
    components: [],
    flags:      interaction.inGuild() ? MessageFlags.Ephemeral : undefined,
  });

  await postToModQueue(interaction, guildId, userId, updatedState);
}

// ============================================================
// MOD ACTIONS
// ============================================================
async function mod_action(interaction, parts) {
  const subAction = parts[2];
  const guildId   = parts[3];
  const userId    = parts[4];

  if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageRoles) &&
      !interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) {
    return interaction.reply({
      content: 'You need Manage Roles permission to approve/reject verifications.',
      flags: MessageFlags.Ephemeral,
    });
  }

  const config = getGuildConfig(guildId);
  if (!config) {
    return interaction.reply({ content: 'Config not found.', flags: MessageFlags.Ephemeral });
  }

  if (subAction === 'approve') {
    await interaction.deferUpdate();
    await withModLock(interaction, guildId, userId, () => mod_approve(interaction, guildId, userId, config));
  } else if (subAction === 'reject') {
    await showRejectModal(interaction, guildId, userId);
  } else if (subAction === 'history') {
    await mod_showHistory(interaction, guildId, userId);
  }
}

async function mod_approve(interaction, guildId, userId, config) {
  const guild = interaction.client.guilds.cache.get(guildId);
  if (!guild) return interaction.followUp({ content: 'Guild not found.', flags: MessageFlags.Ephemeral });

  try {
    // Fetch member, state and the DB record in parallel — independent calls
    const [member, state, dbMember] = await Promise.all([
      guild.members.fetch(userId),
      getState(guildId, userId),
      memberRepo.findMember(userId, guildId).catch(() => null),
    ]);

    // Approving without a live submission would fall through to the SFW/Traveler defaults with no
    // category roles (the INC-001 outcome) — e.g. when another mod rejected this card first.
    if (isStaleModQueueAction(state, dbMember, interaction.message)) {
      interaction.message.delete().catch(() => {});
      return interaction.followUp({ content: STALE_REQUEST_MESSAGE, flags: MessageFlags.Ephemeral });
    }
    if (!state) {
      return interaction.followUp({ content: NO_SUBMISSION_MESSAGE, flags: MessageFlags.Ephemeral });
    }

    const pref = state.contentPreference ?? 'SFW';

    let roleId, roleName;
    if (pref === 'NSFW_ONLY') {
      roleId = config.roles.nsfwOnlyRoleId;
    } else if (pref === 'NSFW') {
      roleId = config.roles.initiateRoleId;
    } else {
      roleId = config.roles.travelerRoleId;
    }

    const resolvedRole = roleId ? guild.roles.cache.get(roleId) : null;
    roleName = resolvedRole?.name ?? 'Verified';

    // Compute final role set in memory — single roles.set() replaces 8-15 sequential add/remove calls
    const toRemoveIds = new Set([
      config.roles.travelerRoleId,
      config.roles.initiateRoleId,
      config.roles.nsfwOnlyRoleId,
      config.roles.unverifiedRoleId,
      config.roles.verificationPendingRoleId,
    ].filter(Boolean));

    const toAddIds = [
      roleId,
      config.roles.baseRoleId,
      ...(state?.selectedRoles ? Object.values(state.selectedRoles).flat() : []),
    ].filter(Boolean);

    const finalRoleIds = [
      ...new Set([
        ...member.roles.cache.filter(r => !toRemoveIds.has(r.id)).map(r => r.id),
        ...toAddIds,
      ]),
    ];

    await member.roles.set(finalRoleIds);

    // All remaining ops are independent — run in parallel
    await Promise.all([
      member.user.send({
        embeds: [embeds.buildApprovedEmbed(guild.name, roleName)],
      }).catch(() => logger.warn('Could not DM approval to ' + member.user.tag)),

      (async () => {
        if (state?.intro && config.channels.introChannelId) {
          const introChannel = guild.channels.cache.get(config.channels.introChannelId)
            ?? await guild.channels.fetch(config.channels.introChannelId).catch(() => null);
          if (introChannel) {
            await introChannel.send({
              content:    `<@${userId}>`,
              embeds:     [embeds.buildPublicIntroEmbed(member, state, config)],
              components: [components.buildIntroChannelButtons(userId)],
            }).catch(err => logger.warn('Failed to post intro channel message for ' + member.user.tag + ': ' + err.message));
          } else {
            logger.warn('Intro channel not found: ' + config.channels.introChannelId);
          }
        }
      })().catch(err => logger.error('Intro channel IIFE crashed for ' + userId + ': ' + err.message)),

      // interaction.message IS the mod queue message — no need to re-fetch
      interaction.message.delete().catch(err =>
        logger.warn('Could not delete mod queue message: ' + err.message)
      ),

      (async () => {
        const verifiedLogChannel = guild.channels.cache.get(config.channels.verifiedLogChannelId);
        if (verifiedLogChannel) {
          await verifiedLogChannel.send({
            embeds: [embeds.buildVerifiedLogEmbed(member, interaction.user, roleName)],
          }).catch(err => logger.warn('Failed to post verified log: ' + err.message));
        }
      })().catch(err => logger.error('Verified log IIFE crashed: ' + err.message)),

      (async () => {
        const logChannel = guild.channels.cache.get(config.channels.logChannelId);
        if (logChannel) {
          await logChannel.send({
            content: `✅ Verified: ${member.user.tag} → @${roleName} | By: ${interaction.user.tag}`,
          }).catch(err => logger.warn('Failed to post log channel message: ' + err.message));
        }
      })().catch(err => logger.error('Log channel IIFE crashed: ' + err.message)),
    ]);

    // Interaction is already deferred — safe to await DB save here
    const roleAssigned = pref === 'NSFW_ONLY' ? 'NSFW_ONLY' : pref === 'NSFW' ? 'INITIATE' : 'TRAVELER';
    await memberRepo.saveMemberOnVerify(userId, guildId, {
      contentPreference: pref,
      roleAssigned,
      selectedRoles: state?.selectedRoles,
      intro:         state?.intro,
    }).catch(err => logger.error('DB save failed on verify:', { error: err.message }));

    eventRepo.logEvent(userId, guildId, 'VERIFIED', {
      triggeredBy: interaction.user.id,
      notes:       `Approved by ${interaction.user.tag}`,
    }).catch(() => {});

    rejectionRepo.markApprovedLater(guildId, userId).catch(() => {});

    await markApproved(guildId, userId);
    logger.info(member.user.tag + ' approved by ' + interaction.user.tag + ' in ' + guild.name);

  } catch (err) {
    // 10007 = Unknown Member (left the guild before mod reviewed)
    if (err.code === 10007 || err.code === 10013) {
      await interaction.message.delete().catch(() => {});
      memberRepo.updateMemberStatus(userId, guildId, 'LEFT_UNVERIFIED').catch(() => {});
      markLeft(guildId, userId).catch(() => {});
      return interaction.followUp({
        content: '⚠️ This member has left the server. Their verification request has been removed from the queue.',
        flags: MessageFlags.Ephemeral,
      }).catch(() => {});
    }
    logger.error('Failed to approve member ' + userId + ':', { error: err.message });
    await interaction.followUp({ content: 'Approval failed: ' + err.message, flags: MessageFlags.Ephemeral }).catch(() => {});
  }
}

async function mod_rejectReason(interaction, parts) {
  const guildId = parts[3];
  const userId  = parts[4];

  const input = readRejectionInput(interaction.fields);
  if (input.error) return interaction.reply({ content: input.error, flags: MessageFlags.Ephemeral });
  const { code: reasonCode, reason } = input;

  const config = getGuildConfig(guildId);
  if (!config) return interaction.reply({ content: 'Config not found.', flags: MessageFlags.Ephemeral });

  const guild = interaction.client.guilds.cache.get(guildId);
  if (!guild) return interaction.reply({ content: 'Guild not found.', flags: MessageFlags.Ephemeral });

  const [state, dbMember] = await Promise.all([
    getState(guildId, userId),
    memberRepo.findMember(userId, guildId).catch(() => null),
  ]);

  // Another mod may have handled this while the modal was open, or the member edited and resubmitted
  if (isStaleModQueueAction(state, dbMember, interaction.message)) {
    interaction.message?.delete().catch(() => {});
    return interaction.reply({ content: STALE_REQUEST_MESSAGE, flags: MessageFlags.Ephemeral });
  }

  await interaction.deferUpdate();

  try {
    const member = await guild.members.fetch(userId);

    // Archive first so the submission survives even if a later step fails
    const rejection = await rejectionRepo.createRejection(guildId, userId, {
      reason,
      reasonCode,
      rejectedBy:    interaction.user.id,
      rejectedByTag: interaction.user.tag,
      submission:    state
        ? { intro: state.intro, contentPreference: state.contentPreference, selectedRoles: state.selectedRoles }
        : null,
    }).catch(err => {
      logger.error('Failed to archive rejection for ' + userId + ':', { error: err.message });
      return null;
    });
    const history = rejection
      ? await rejectionRepo.getRejectionsForMember(guildId, userId).catch(() => [rejection])
      : [];

    // Remove pending role from cache — no sequential dependency on DM/delete
    const pendingRole = guild.roles.cache.get(config.roles.verificationPendingRoleId);
    if (pendingRole) await member.roles.remove(pendingRole).catch(() => {});

    // All remaining ops are independent — run in parallel
    await Promise.all([
      member.user.send({
        embeds: [embeds.buildRejectedEmbed(reason, { prefill: Boolean(rejection?.submission?.intro) })],
      }).catch(() => {}),

      interaction.message.delete().catch(err =>
        logger.warn('Could not delete mod queue message: ' + err.message)
      ),

      postRejectionLog(guild, config, member, interaction.user, reason, rejection, history),

      (async () => {
        const logChannel = guild.channels.cache.get(config.channels.logChannelId);
        if (logChannel) {
          const attempt = rejection ? ` | Attempt #${rejection.rejectionNo}` : '';
          await logChannel.send({
            content: `❌ Rejected: ${member.user.tag} | By: ${interaction.user.tag} | Reason: ${reason}${attempt}`,
          }).catch(() => {});
        }
      })(),
    ]);

    memberRepo.updateMemberStatus(userId, guildId, 'REJECTED').catch(() => {});

    eventRepo.logEvent(userId, guildId, 'REJECTED', {
      triggeredBy: interaction.user.id,
      notes:       `Reason: ${reason}`,
    }).catch(() => {});

    await markRejected(guildId, userId);
    logger.info(member.user.tag + ' rejected by ' + interaction.user.tag);

  } catch (err) {
    // 10007 = Unknown Member (left the guild before mod reviewed)
    if (err.code === 10007 || err.code === 10013) {
      await interaction.message.delete().catch(() => {});
      memberRepo.updateMemberStatus(userId, guildId, 'LEFT_UNVERIFIED').catch(() => {});
      markLeft(guildId, userId).catch(() => {});
      return interaction.followUp({
        content: '⚠️ This member has left the server. Their verification request has been removed from the queue.',
        flags: MessageFlags.Ephemeral,
      }).catch(() => {});
    }
    logger.error('Failed to reject member ' + userId + ':', { error: err.message });
    await interaction.followUp({ content: 'Rejection failed: ' + err.message, flags: MessageFlags.Ephemeral }).catch(() => {});
  }
}

// ============================================================
// REJECTION HISTORY — rejected log card + mod history viewer
// ============================================================

// Rejecting is a core mod action, so if Discord ever refuses the newer select-in-modal payload we fall
// back to the plain single-box modal instead of leaving mods unable to reject.
async function showRejectModal(interaction, guildId, userId) {
  try {
    await interaction.showModal(components.buildRejectPresetModal(guildId, userId));
  } catch (err) {
    logger.warn('Reject preset modal failed — using the plain reason modal: ' + err.message);
    await interaction.showModal(components.buildRejectReasonModal(guildId, userId));
  }
}

// Reads either modal: preset select + note, or the plain fallback's single reason box
function readRejectionInput(fields) {
  if (!fields.fields.has('preset')) {
    return { code: null, reason: fields.getTextInputValue('reason').trim() };
  }

  const code   = fields.getStringSelectValues('preset')[0];
  const note   = fields.getTextInputValue('note').trim();
  const preset = getPreset(code);

  if (!preset) return { error: '❌ That reason was not recognised — please try rejecting again.' };
  if (code === 'other' && note.length < MIN_OTHER_REASON) {
    return { error: `❌ Choosing “Other” needs a message of at least ${MIN_OTHER_REASON} characters — the member sees it. Please try again.` };
  }
  return { code, reason: composeReason(code, note) };
}

// Runs an approve/reject under the per-member lock; the loser is told instead of racing the winner
async function withModLock(interaction, guildId, userId, fn) {
  const outcome = await withReviewLock(guildId, userId, fn);
  if (!outcome.busy) return;

  const payload = { content: BUSY_REQUEST_MESSAGE, flags: MessageFlags.Ephemeral };
  if (interaction.deferred || interaction.replied) await interaction.followUp(payload).catch(() => {});
  else await interaction.reply(payload).catch(() => {});
}

// A queue card is stale when the member's live submission is no longer the one this card shows.
// No active state is only conclusive when the members table says the request was already settled —
// older queue cards can predate verification_states and must stay actionable.
function isStaleModQueueAction(state, dbMember, message) {
  if (state) {
    return state.step !== STEPS.PENDING
      || Boolean(state.modMessageId && message && state.modMessageId !== message.id);
  }
  return ['VERIFIED', 'REJECTED', 'LEFT_UNVERIFIED'].includes(dbMember?.verification_status);
}

async function postRejectionLog(guild, config, member, modUser, reason, rejection, history) {
  const channel = guild.channels.cache.get(config.channels.rejectedLogChannelId);
  if (!channel) return;

  const legacyPayload = { embeds: [embeds.buildRejectedLogEmbed(member, modUser, reason)] };
  let payloads = [legacyPayload];
  if (rejection) {
    try {
      payloads = embeds.buildRejectedLogMessages(member, rejection, history, config);
    } catch (err) {
      logger.error('Could not build rejected log cards — posting summary only:', { error: err.message });
    }
  }

  const sentIds = [];
  for (const payload of payloads) {
    const sent = await channel.send(payload).catch(err => {
      logger.warn('Failed to post rejected log: ' + err.message);
      return null;
    });
    if (sent) sentIds.push(sent.id);
  }

  if (rejection && sentIds.length > 0) {
    await rejectionRepo.setLogMessageIds(rejection.id, sentIds)
      .catch(err => logger.warn('Could not save rejected log message ids: ' + err.message));
  }
}

async function mod_showHistory(interaction, guildId, userId) {
  const rejections = await rejectionRepo.getRejectionsForMember(guildId, userId).catch(() => []);
  if (rejections.length === 0) {
    return interaction.reply({ content: 'No rejection history found for this member.', flags: MessageFlags.Ephemeral });
  }

  await interaction.reply({
    embeds:     [embeds.buildRejectionHistoryEmbed(userId, rejections)],
    components: [components.buildRejectionHistorySelect(guildId, userId, rejections)],
    flags:      MessageFlags.Ephemeral,
  });
}

async function mod_historyView(interaction, parts) {
  const guildId = parts[3];
  const userId  = parts[4];

  if (!isModerator(interaction)) {
    return interaction.reply({ content: 'Mod panel is for moderators only.', flags: MessageFlags.Ephemeral });
  }

  const rejections = await rejectionRepo.getRejectionsForMember(guildId, userId).catch(() => []);
  if (rejections.length === 0) {
    return interaction.update({ content: 'No rejection history found for this member.', embeds: [], components: [] });
  }

  const picked = rejections.find(r => String(r.rejectionNo) === interaction.values[0]);
  if (!picked) {
    return interaction.update({
      embeds:     [embeds.buildRejectionHistoryEmbed(userId, rejections)],
      components: [components.buildRejectionHistorySelect(guildId, userId, rejections)],
    });
  }

  const user = interaction.client.users.cache.get(userId)
    ?? await interaction.client.users.fetch(userId).catch(() => null);

  await interaction.update({
    embeds:     [embeds.buildRejectionDetailEmbed(picked, getGuildConfig(guildId), { user })],
    components: [components.buildRejectionHistorySelect(guildId, userId, rejections, String(picked.rejectionNo))],
  });
}

// ============================================================
// SHARED HELPERS
// ============================================================

async function showContentPreference(interaction, guildId, userId, config) {
  if (config.settings.skipContentPreference) {
    await updateState(guildId, userId, { step: STEPS.INTRO, contentPreference: 'NSFW' });
    return interaction.update({
      embeds:     [embeds.buildIntroPromptEmbed()],
      components: [components.buildOpenIntroButton(guildId, userId)],
    });
  }

  await updateState(guildId, userId, { step: STEPS.CONTENT });
  await interaction.update({
    embeds:     [embeds.buildContentPrefEmbed(config)],
    components: [components.buildContentPrefButtons(guildId, userId, config.settings.nsfwEnabled)],
  });
}

async function postToModQueue(interaction, guildId, userId, state) {
  if (state?.modMessageId) {
    logger.warn(`Duplicate mod queue blocked for ${userId} — already queued`);
    return;
  }

  const guild  = interaction.client.guilds.cache.get(guildId);
  const config = getGuildConfig(guildId);
  if (!guild || !config) return;

  try {
    const member          = await guild.members.fetch(userId);
    const modQueueChannel = guild.channels.cache.get(config.channels.modQueueChannelId);

    if (!modQueueChannel) {
      logger.warn('Mod queue channel not found in guild ' + guildId);
      return;
    }

    const pendingRole = guild.roles.cache.get(config.roles.verificationPendingRoleId);
    if (pendingRole) await member.roles.add(pendingRole).catch(() => {});

    const [otherGuildIds, subscribers, rejections, risk] = await Promise.all([
      memberRepo.getVerifiedInOtherGuilds(userId, guildId).catch(() => []),
      modSubRepo.getEnabledSubscribers(guildId).catch(() => []),
      rejectionRepo.getRejectionsForMember(guildId, userId).catch(err => {
        logger.warn('Could not load rejection history for ' + userId + ': ' + err.message);
        return [];
      }),
      reviewRepo.getRiskSignals(guildId, userId).catch(err => {
        logger.warn('Could not load risk signals for ' + userId + ': ' + err.message);
        return null;
      }),
    ]);

    // Cross-server verification check
    const crossVerifiedIn = otherGuildIds
      .map(gid => getGuildConfig(gid)?.guildName)
      .filter(Boolean);

    const crossRejected = (risk?.rejectedElsewhere ?? []).map(r => ({
      name:  getGuildConfig(r.guildId)?.guildName ?? 'another server',
      count: r.count,
    }));

    // Ping subscribed mods
    const mentions = subscribers.map(s => `<@${s.discord_user_id}>`).join(' ');

    // The card must always reach the queue, so a history-rendering bug falls back to the plain card
    let queueEmbed;
    try {
      queueEmbed = embeds.buildModQueueEmbed(member, state, config, crossVerifiedIn, rejections, { risk, crossRejected });
    } catch (err) {
      logger.error('Mod queue card with rejection history failed — posting without it:', { error: err.message });
      queueEmbed = embeds.buildModQueueEmbed(member, state, config, crossVerifiedIn);
    }

    const modMsg = await modQueueChannel.send({
      content:    mentions || undefined,
      embeds:     [queueEmbed],
      components: [components.buildModQueueButtons(guildId, userId, rejections.length)],
    });

    await updateState(guildId, userId, { modMessageId: modMsg.id });

    memberRepo.updateMemberStatus(userId, guildId, 'AWAITING_MOD').catch(() => {});

    const logChannel = guild.channels.cache.get(config.channels.logChannelId);
    if (logChannel) {
      const resubmission = rejections.length > 0 ? ` (resubmission after ${rejections.length} rejection${rejections.length > 1 ? 's' : ''})` : '';
      await logChannel.send({ content: 'Intro Submitted: ' + interaction.user.tag + ' — awaiting mod review' + resubmission });
    }

    logger.info('Mod queue entry created for ' + interaction.user.tag + ' in ' + guild.name);

  } catch (err) {
    logger.error('Failed to create mod queue entry for ' + userId + ':', { error: err.message });
  }
}

// ============================================================
// SLASH COMMAND HANDLERS
// ============================================================

// ============================================================
// PANEL ACTIONS
// ============================================================

async function panel_action(interaction, parts) {
  const sub     = parts[2];
  const guildId = parts[3];

  if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageRoles) &&
      !interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) {
    return interaction.reply({ content: 'Mod panel is for moderators only.', flags: MessageFlags.Ephemeral });
  }

  if      (sub === 'refresh')       await panel_refresh(interaction, guildId);
  else if (sub === 'notify')        await panel_showNotifyPrefs(interaction, guildId);
  else if (sub === 'notify-toggle') await panel_toggleNotify(interaction, guildId);
  else if (sub === 'settings')      await panel_showSettings(interaction, guildId);
  else if (sub === 'stg-reminder')   await panel_toggleSetting(interaction, guildId, 'reminderEnabled');
  else if (sub === 'stg-kick')       await panel_toggleSetting(interaction, guildId, 'autoKickEnabled');
  else if (sub === 'stg-invite')     await panel_toggleSetting(interaction, guildId, 'kickInviteEnabled');
  else if (sub === 'stg-dm-buttons') await panel_toggleSetting(interaction, guildId, 'reminderButtonsEnabled', areReminderButtonsEnabled);
  else if (sub === 'stg-edit')       await panel_editSettings(interaction, guildId);
  else if (sub === 'stg-preview')    await panel_previewReminder(interaction, guildId);
  else if (sub === 'stg-edit-msg')   await panel_editReminderMessage(interaction, guildId);
  else if (sub === 'stg-rejected')   await panel_editRejectionSettings(interaction, guildId);
  else if (sub === 'stg-mods-role')  await panel_setModsRole(interaction, guildId);
  else if (sub === 'mods-role-sel')  await panel_saveModsRole(interaction, guildId);
  else if (sub === 'timerange')     await panel_timeRange(interaction, guildId);
  else if (sub === 'rejections')    await panel_showRejections(interaction, guildId);
  else if (sub === 'members')       await panel_showMembers(interaction, guildId);
  else if (sub === 'notifyall')     await panel_notifyAllUnverified(interaction, guildId);
  else if (sub === 'cleanupleft')   await cmd_cleanupLeft(interaction, guildId);
  else if (sub === 'fix-desync')    await panel_fixDesync(interaction, guildId);
  else if (sub === 'search')        await reviewLog.panel_openLauncher(interaction, guildId);
  else if (sub === 'rolecheck')     await roleCheck.panel_openLauncher(interaction, guildId);
  else if (sub === 'theme')         await theme.panel_openTheme(interaction, guildId);
}

async function panel_refresh(interaction, guildId) {
  await interaction.deferUpdate();
  try {
    const config = getGuildConfig(guildId);
    const days   = config?.panelTimeRange ?? 7;
    const [stats, subscriberCount] = await Promise.all([
      statsRepo.getStats(guildId, days),
      modSubRepo.getEnabledCount(guildId),
    ]);
    await interaction.editReply({
      embeds:     [embeds.buildModPanelEmbed(stats, subscriberCount, days, guildId)],
      components: components.buildModPanelComponents(guildId),
    });
  } catch (err) {
    logger.error('Panel refresh failed:', { error: err.message });
    await interaction.followUp({ content: 'Failed to refresh stats.', flags: MessageFlags.Ephemeral }).catch(() => {});
  }
}

async function panel_timeRange(interaction, guildId) {
  await interaction.deferUpdate();
  try {
    const days   = parseInt(interaction.values[0]);
    const config = getGuildConfig(guildId);
    if (config) config.panelTimeRange = days;
    const [stats, subscriberCount] = await Promise.all([
      statsRepo.getStats(guildId, days),
      modSubRepo.getEnabledCount(guildId),
    ]);
    await interaction.editReply({
      embeds:     [embeds.buildModPanelEmbed(stats, subscriberCount, days, guildId)],
      components: components.buildModPanelComponents(guildId),
    });
  } catch (err) {
    logger.error('Panel time range failed:', { error: err.message });
    await interaction.followUp({ content: 'Failed to update stats.', flags: MessageFlags.Ephemeral }).catch(() => {});
  }
}

async function panel_showRejections(interaction, guildId) {
  const config  = getGuildConfig(guildId);
  const days    = config?.panelTimeRange ?? 7;
  const reasons = await statsRepo.getTopRejectionReasons(guildId, days).catch(() => []);
  await interaction.reply({
    embeds: [embeds.buildRejectionStatsEmbed(reasons, days)],
    flags:  MessageFlags.Ephemeral,
  });
}

async function panel_showMembers(interaction, guildId) {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  try {
    const rows          = await memberRepo.getUnverifiedMembers(guildId);
    const config        = getGuildConfig(guildId);
    const pendingRoleId = config?.roles?.verificationPendingRoleId;
    const guild         = interaction.guild ?? interaction.client.guilds.cache.get(guildId);

    const notStarted    = [];
    const pendingReview = [];

    for (const row of rows) {
      // DB status is authoritative — works correctly even after bot restart
      // when guild.members.cache may not be fully populated
      const isAwaitingMod = row.verification_status === 'AWAITING_MOD';
      const discordMember = guild?.members.cache.get(row.discord_user_id);
      const hasPendingRole = pendingRoleId && discordMember?.roles.cache.has(pendingRoleId);
      if (isAwaitingMod || hasPendingRole) {
        pendingReview.push(row);
      } else {
        notStarted.push(row);
      }
    }

    await interaction.editReply({
      embeds: [embeds.buildUnverifiedListEmbed(notStarted, pendingReview)],
    });
  } catch (err) {
    logger.error('Panel members failed:', { error: err.message });
    await interaction.editReply({ content: 'Failed to fetch member list.' });
  }
}

async function panel_notifyAllUnverified(interaction, guildId) {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  try {
    const rows = await memberRepo.getUnverifiedMembers(guildId);
    if (rows.length === 0) {
      return interaction.editReply({ content: '✅ No unverified members to notify.' });
    }

    const config        = getGuildConfig(guildId);
    const pendingRoleId = config?.roles?.verificationPendingRoleId;
    const vs            = config?.verificationSettings ?? {};
    const guild         = interaction.guild ?? interaction.client.guilds.cache.get(guildId);

    let sent = 0, failed = 0, skipped = 0;

    for (const row of rows) {
      try {
        const discordMember = guild.members.cache.get(row.discord_user_id)
          ?? await guild.members.fetch(row.discord_user_id).catch(() => null);
        if (!discordMember) { skipped++; continue; }
        if (pendingRoleId && discordMember.roles.cache.has(pendingRoleId)) { skipped++; continue; }
        // Member stopped or snoozed their own reminders from the DM buttons — respect that here too
        if (row.reminders_stopped_at) { skipped++; continue; }
        if (row.reminders_snoozed_until && new Date(row.reminders_snoozed_until) > new Date()) { skipped++; continue; }

        await discordMember.user.send({
          embeds: [embeds.buildReminderDMEmbed(guild.name, vs.autoKickEnabled, vs.autoKickHours, vs)],
          components: areReminderButtonsEnabled(vs) ? [components.buildReminderDMButtons(guildId)] : [],
        });
        await memberRepo.markReminderSent(row.discord_user_id, guildId);
        sent++;
      } catch {
        failed++;
      }
    }

    logger.info(`Manual notify-all by ${interaction.user.tag} in ${guildId}: sent=${sent} failed=${failed} skipped=${skipped}`);
    await interaction.editReply({
      content: [
        `📢 **Notification Complete**`,
        `✅ Sent: **${sent}**`,
        `❌ Failed (DMs closed): **${failed}**`,
        `⏭️ Skipped (not in server, pending review, or stopped/snoozed their reminders): **${skipped}**`,
      ].join('\n'),
    });
  } catch (err) {
    logger.error('Panel notifyall failed:', { error: err.message });
    await interaction.editReply({ content: 'Failed to send notifications.' });
  }
}

async function panel_showNotifyPrefs(interaction, guildId) {
  const subscribed = await modSubRepo.isSubscribed(interaction.user.id, guildId).catch(() => false);
  await interaction.reply({
    embeds: [{
      color:       subscribed ? 0x57F287 : 0xED4245,
      title:       '🔔 Your Notification Preference',
      description: subscribed
        ? "You're **subscribed** — you'll be pinged when a new verification arrives."
        : "You're **unsubscribed** — you won't receive pings for new verifications.",
    }],
    components: [components.buildNotifyToggleButton(guildId, subscribed)],
    flags:      MessageFlags.Ephemeral,
  });
}

async function panel_toggleNotify(interaction, guildId) {
  const newState = await modSubRepo.toggleSubscription(interaction.user.id, guildId).catch(() => null);
  if (newState === null) {
    return interaction.update({ content: 'Failed to update preference.', components: [] });
  }
  await interaction.update({
    embeds: [{
      color:       newState ? 0x57F287 : 0xED4245,
      title:       '🔔 Notifications Updated',
      description: newState
        ? "✅ Notifications **enabled** — you'll be pinged on new verifications."
        : "🔕 Notifications **disabled** — no more pings.",
    }],
    components: [components.buildNotifyToggleButton(guildId, newState)],
  });
}

async function panel_showSettings(interaction, guildId) {
  const config     = getGuildConfig(guildId);
  // DB is source of truth — falls back to JSON defaults if no DB row yet
  const dbSettings = await settingsRepo.getVerifSettings(guildId).catch(() => null);
  const settings   = dbSettings ?? config?.verificationSettings ?? {};
  await interaction.reply({
    embeds:     [embeds.buildVerifSettingsEmbed(settings)],
    components: components.buildVerifSettingsComponents(guildId, settings),
    flags:      MessageFlags.Ephemeral,
  });
}

// readCurrent: settings whose default is ON (e.g. reminderButtonsEnabled) pass their own reader
async function panel_toggleSetting(interaction, guildId, key, readCurrent = s => Boolean(s[key])) {
  const config     = getGuildConfig(guildId);
  const dbSettings = await settingsRepo.getVerifSettings(guildId).catch(() => null);
  const current    = dbSettings ?? config?.verificationSettings ?? {};
  const updated    = { ...current, [key]: !readCurrent(current) };
  await settingsRepo.saveVerifSettings(guildId, updated);
  // Keep in-memory cache in sync so scheduled job picks up changes immediately
  if (config) config.verificationSettings = updated;
  await interaction.update({
    embeds:     [embeds.buildVerifSettingsEmbed(updated)],
    components: components.buildVerifSettingsComponents(guildId, updated),
  });
}

async function panel_setModsRole(interaction, guildId) {
  const config     = getGuildConfig(guildId);
  const dbSettings = await settingsRepo.getVerifSettings(guildId).catch(() => null);
  const current    = dbSettings ?? config?.verificationSettings ?? {};
  const currentRole = current.modsRoleId
    ? `Current: <@&${current.modsRoleId}>\n\n`
    : '';
  await interaction.reply({
    content: `${currentRole}Select the role to ping in unverified-leave DMs:`,
    components: components.buildModsRoleSelectComponents(guildId),
    flags: MessageFlags.Ephemeral,
  });
}

async function panel_saveModsRole(interaction, guildId) {
  const roleId     = interaction.values[0];
  const config     = getGuildConfig(guildId);
  const dbSettings = await settingsRepo.getVerifSettings(guildId).catch(() => null);
  const current    = dbSettings ?? config?.verificationSettings ?? {};
  const updated    = { ...current, modsRoleId: roleId };

  await settingsRepo.saveVerifSettings(guildId, updated);
  if (config) config.verificationSettings = updated;

  await interaction.update({
    content: `✅ Mods role set to <@&${roleId}>. Members who leave unverified will be directed to ping this role.`,
    components: [],
  });
}

async function panel_editSettings(interaction, guildId) {
  const config     = getGuildConfig(guildId);
  const dbSettings = await settingsRepo.getVerifSettings(guildId).catch(() => null);
  const settings   = dbSettings ?? config?.verificationSettings;
  await interaction.showModal(components.buildVerifSettingsModal(guildId, settings));
}

/**
 * Mod ko ephemeral preview dikhata hai — exactly what unverified members get (buttons disabled).
 */
function buildReminderPreview(interaction, guildId, settings, note) {
  const guildName = interaction.guild?.name ?? interaction.client.guilds.cache.get(guildId)?.name ?? 'this server';
  return {
    content: note,
    embeds: [embeds.buildReminderDMEmbed(guildName, settings.autoKickEnabled, settings.autoKickHours, settings)],
    components: areReminderButtonsEnabled(settings) ? [components.buildReminderDMButtons(guildId, { disabled: true })] : [],
    flags: MessageFlags.Ephemeral,
  };
}

async function panel_previewReminder(interaction, guildId) {
  const config     = getGuildConfig(guildId);
  const dbSettings = await settingsRepo.getVerifSettings(guildId).catch(() => null);
  const settings   = dbSettings ?? config?.verificationSettings ?? {};
  await interaction.reply(buildReminderPreview(interaction, guildId, settings,
    '👁️ **Preview** — this is the reminder DM unverified members get. Buttons are disabled here.'));
}

async function panel_editReminderMessage(interaction, guildId) {
  const config     = getGuildConfig(guildId);
  const dbSettings = await settingsRepo.getVerifSettings(guildId).catch(() => null);
  const settings   = dbSettings ?? config?.verificationSettings ?? {};
  await interaction.showModal(components.buildReminderMessageModal(guildId, settings, {
    title:   embeds.DEFAULT_REMINDER_TITLE,
    message: embeds.DEFAULT_REMINDER_MESSAGE,
  }));
}

async function modal_saveReminderMessage(interaction, parts) {
  const guildId = parts[3];

  if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageRoles) &&
      !interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) {
    return interaction.reply({ content: 'Mod panel is for moderators only.', flags: MessageFlags.Ephemeral });
  }

  const title   = interaction.fields.getTextInputValue('reminderTitle').trim();
  const message = interaction.fields.getTextInputValue('reminderMessage').trim();

  const config     = getGuildConfig(guildId);
  const dbSettings = await settingsRepo.getVerifSettings(guildId).catch(() => null);
  const current    = dbSettings ?? config?.verificationSettings ?? {};
  const updated    = { ...current };
  // Blank or unchanged default = store nothing, so future default text changes still apply
  if (title && title !== embeds.DEFAULT_REMINDER_TITLE)       updated.reminderTitle = title;   else delete updated.reminderTitle;
  if (message && message !== embeds.DEFAULT_REMINDER_MESSAGE) updated.reminderMessage = message; else delete updated.reminderMessage;

  await settingsRepo.saveVerifSettings(guildId, updated);
  if (config) config.verificationSettings = updated;
  logger.info(`Reminder message updated by ${interaction.user.tag} in ${guildId}`);

  await interaction.reply(buildReminderPreview(interaction, guildId, updated,
    '✅ **Reminder message saved.** Here\'s how it looks now:'));
}

async function modal_saveVerifSettings(interaction, parts) {
  const guildId = parts[3];

  if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageRoles) &&
      !interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) {
    return interaction.reply({ content: 'Mod panel is for moderators only.', flags: MessageFlags.Ephemeral });
  }

  const reminderHoursRaw = parseInt(interaction.fields.getTextInputValue('reminderHours').trim());
  const autoKickHoursRaw = parseInt(interaction.fields.getTextInputValue('autoKickHours').trim());
  const inviteLink       = interaction.fields.getTextInputValue('inviteLink').trim() || '';

  if (isNaN(reminderHoursRaw) || reminderHoursRaw < 1 || isNaN(autoKickHoursRaw) || autoKickHoursRaw < 1) {
    return interaction.reply({ content: '❌ Invalid hours — enter a positive number (minimum 1).', flags: MessageFlags.Ephemeral });
  }

  const reminderStop = parseReminderStopDays(interaction.fields.getTextInputValue('reminderStopDays'), reminderHoursRaw);
  if (reminderStop.error) {
    return interaction.reply({ content: reminderStop.error, flags: MessageFlags.Ephemeral });
  }

  const config     = getGuildConfig(guildId);
  const dbSettings = await settingsRepo.getVerifSettings(guildId).catch(() => null);
  const current    = dbSettings ?? config?.verificationSettings ?? {};
  const updated    = {
    ...current,
    reminderHours:    reminderHoursRaw,
    reminderStopDays: reminderStop.value,
    autoKickHours:    autoKickHoursRaw,
    kickInviteLink:   inviteLink,
  };
  await settingsRepo.saveVerifSettings(guildId, updated);
  if (config) config.verificationSettings = updated;

  await interaction.reply({
    embeds:     [embeds.buildVerifSettingsEmbed(updated)],
    components: components.buildVerifSettingsComponents(guildId, updated),
    flags:      MessageFlags.Ephemeral,
  });
}

// Rejected-member settings live in their own modal: the main settings modal is already at
// Discord's limit of 5 inputs.
async function panel_editRejectionSettings(interaction, guildId) {
  const config     = getGuildConfig(guildId);
  const dbSettings = await settingsRepo.getVerifSettings(guildId).catch(() => null);
  const settings   = dbSettings ?? config?.verificationSettings ?? {};
  await interaction.showModal(components.buildRejectionSettingsModal(guildId, settings));
}

async function modal_saveRejectionSettings(interaction, parts) {
  const guildId = parts[3];

  if (!isModerator(interaction)) {
    return interaction.reply({ content: 'Mod panel is for moderators only.', flags: MessageFlags.Ephemeral });
  }

  const retentionRaw  = interaction.fields.getTextInputValue('rejectionRetentionDays').trim();
  const retentionDays = /^\d{1,4}$/.test(retentionRaw) ? parseInt(retentionRaw, 10) : NaN;
  if (isNaN(retentionDays) || retentionDays > MAX_RETENTION_DAYS) {
    return interaction.reply({
      content: `❌ Invalid retention — enter whole days between 0 (keep forever) and ${MAX_RETENTION_DAYS}.`,
      flags: MessageFlags.Ephemeral,
    });
  }

  const reminderRaw  = interaction.fields.getTextInputValue('rejectionReminderDays').trim();
  const reminderDays = /^\d{1,2}$/.test(reminderRaw) ? parseInt(reminderRaw, 10) : NaN;
  if (isNaN(reminderDays) || reminderDays > MAX_REMINDER_DAYS) {
    return interaction.reply({
      content: `❌ Invalid reminder — enter whole days between 0 (off) and ${MAX_REMINDER_DAYS}.`,
      flags: MessageFlags.Ephemeral,
    });
  }

  const config     = getGuildConfig(guildId);
  const dbSettings = await settingsRepo.getVerifSettings(guildId).catch(() => null);
  const current    = dbSettings ?? config?.verificationSettings ?? {};
  const updated    = { ...current, rejectionRetentionDays: retentionDays, rejectionReminderDays: reminderDays };
  await settingsRepo.saveVerifSettings(guildId, updated);
  if (config) config.verificationSettings = updated;

  const warnings = [];
  if ((current.rejectionRetentionDays ?? 0) !== retentionDays && retentionDays > 0) {
    warnings.push(`⚠️ Rejected submissions older than **${retentionDays} days** will be permanently deleted at the next sweep (within 30 minutes), including their rejected-log copies.`);
  }
  if ((current.rejectionReminderDays ?? 0) !== reminderDays && reminderDays > 0) {
    warnings.push(`📬 Members rejected **${reminderDays}–${reminderDays + REMINDER_WINDOW_DAYS} days** ago who still haven't resubmitted will get one reminder DM from the next sweep (up to 25 per 30 minutes). Members who pressed Stop or Snooze on a reminder are skipped.`);
  }

  await interaction.reply({
    content:    warnings.length > 0 ? warnings.join('\n') : undefined,
    embeds:     [embeds.buildVerifSettingsEmbed(updated)],
    components: components.buildVerifSettingsComponents(guildId, updated),
    flags:      MessageFlags.Ephemeral,
  });
}

// ============================================================
// REMINDER DM BUTTONS (member side, in DMs)
// customId: verif:remind:{action}:{guildId}
// ============================================================

async function remind_action(interaction, parts) {
  const sub       = parts[2];
  const guildId   = parts[3];
  const userId    = interaction.user.id;
  const guildName = interaction.client.guilds.cache.get(guildId)?.name ?? 'the server';

  if (sub === 'stop') {
    const stopped = await memberRepo.stopReminders(userId, guildId);
    if (stopped) {
      await eventRepo.logEvent(userId, guildId, 'REMINDERS_STOPPED').catch(() => {});
      logger.info(`Member ${userId} stopped verification reminders in ${guildId}`);
    }
    await interaction.update({
      content: `🔕 Done — you won't get any more verification reminders from **${guildName}**. You can still verify any time from the server's verify channel.`,
      components: [],
    });
  }
  else if (sub === 'snooze') {
    await remind_applySnooze(interaction, guildId, parts[4], guildName);
  }
  else if (sub === 'snoozecustom') {
    await interaction.showModal(components.buildSnoozeModal(guildId));
  }
}

async function remind_snoozeSubmit(interaction, parts) {
  const guildId   = parts[3];
  const guildName = interaction.client.guilds.cache.get(guildId)?.name ?? 'the server';
  await remind_applySnooze(interaction, guildId, interaction.fields.getTextInputValue('days'), guildName);
}

async function remind_applySnooze(interaction, guildId, rawDays, guildName) {
  const userId = interaction.user.id;
  const parsed = parseSnoozeDays(rawDays);
  if (parsed.error) {
    return interaction.reply({ content: `❌ ${parsed.error}`, flags: MessageFlags.Ephemeral });
  }

  const until = await memberRepo.snoozeReminders(userId, guildId, parsed.value);
  // Modal submits from a DM button can update that DM; anything else gets a reply
  const respond = payload => (interaction.isButton() || interaction.isFromMessage?.())
    ? interaction.update(payload)
    : interaction.reply(payload);

  if (!until) {
    return respond({
      content: `You're not getting verification reminders from **${guildName}** anymore, so there's nothing to snooze.`,
      components: [],
    });
  }

  await eventRepo.logEvent(userId, guildId, 'REMINDERS_SNOOZED', { notes: `${parsed.value} day(s)` }).catch(() => {});
  logger.info(`Member ${userId} snoozed verification reminders in ${guildId} for ${parsed.value} day(s)`);
  const ts = Math.floor(new Date(until).getTime() / 1000);
  await respond({
    content: `😴 Snoozed — no reminders from **${guildName}** for **${parsed.value} day${parsed.value === 1 ? '' : 's'}**. You'll get one last reminder <t:${ts}:R> (<t:${ts}:f>). You can still verify any time.`,
    components: [],
  });
}

// ============================================================
// SLASH COMMAND HANDLERS
// ============================================================

async function handleSlashCommand(interaction) {
  const cmd = interaction.commandName;
  if      (cmd === 'ping')            await cmd_ping(interaction);
  else if (cmd === 'setup-verify')    await cmd_setupVerify(interaction);
  else if (cmd === 'setup-mod-panel') await cmd_setupModPanel(interaction);
  else if (cmd === 'edit-config')     await cmd_editConfig(interaction);
  else if (cmd === 'reload-config')   await cmd_reloadConfig(interaction);
  else if (cmd === 'cleanup-left')    await cmd_cleanupLeft(interaction, interaction.guildId);
  else if (cmd === 'verify-me')       await cmd_verifyMe(interaction);
  else if (cmd === 'member')          await reviewLog.cmd_member(interaction);
  else if (cmd === 'review-log')      await reviewLog.cmd_reviewLog(interaction);
  else if (cmd === 'join-stats')      await joinStats.cmd_joinStats(interaction);
  else if (cmd === 'invite-label')    await joinStats.cmd_inviteLabel(interaction);
  else await interaction.reply({ content: 'Unknown command: /' + cmd, flags: MessageFlags.Ephemeral });
}

async function cmd_ping(interaction) {
  const latency = Date.now() - interaction.createdTimestamp;
  await interaction.reply({
    content: 'Pong! Latency: ' + latency + 'ms | API: ' + interaction.client.ws.ping + 'ms',
    flags: MessageFlags.Ephemeral,
  });
}

async function cmd_setupVerify(interaction) {
  if (!interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) {
    return interaction.reply({ content: 'Administrator permission required.', flags: MessageFlags.Ephemeral });
  }

  const config = getGuildConfig(interaction.guildId);
  if (!config) {
    return interaction.reply({ content: 'Guild config not found. Check guild-configs/ folder.', flags: MessageFlags.Ephemeral });
  }

  const channelId = config.channels.verifyChannelId || config.channels.welcomeChannelId;
  const channel   = interaction.guild.channels.cache.get(channelId);
  if (!channel) {
    return interaction.reply({ content: 'Verify channel not found. Check verifyChannelId in guild config.', flags: MessageFlags.Ephemeral });
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  const panelMsg = await channel.send({
    embeds:     [embeds.buildVerifyPanelEmbed(config)],
    components: [components.buildPersistentVerifyButton(interaction.guildId)],
  });

  await panelMsg.pin().catch(() => logger.warn('Could not auto-pin verification panel — pin it manually'));

  await interaction.editReply({
    content: 'Verification panel posted in <#' + channelId + '>! Pinned automatically (or pin manually if needed).',
  });

  logger.info('/setup-verify run by ' + interaction.user.tag + ' in guild ' + interaction.guildId);
}

async function cmd_setupModPanel(interaction) {
  if (!interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) {
    return interaction.reply({ content: 'Administrator permission required.', flags: MessageFlags.Ephemeral });
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  try {
    const guildId = interaction.guildId;
    const [stats, subscriberCount] = await Promise.all([
      statsRepo.getStats(guildId, 7),
      modSubRepo.getEnabledCount(guildId),
    ]);

    const panelMsg = await interaction.channel.send({
      embeds:     [embeds.buildModPanelEmbed(stats, subscriberCount, 7, guildId)],
      components: components.buildModPanelComponents(guildId),
    });

    await panelMsg.pin().catch(() => logger.warn('Could not pin mod panel — pin it manually'));

    const panelData = { panelMessageId: panelMsg.id, panelChannelId: interaction.channelId };
    // Persist to DB so panel survives Railway redeploys (JSON file is ephemeral on Railway)
    await settingsRepo.savePanelConfig(interaction.guildId, panelData);
    // Also update in-memory config immediately so auto-refresh works without restart
    saveGuildConfig(interaction.guildId, panelData);

    await interaction.editReply({ content: '✅ Mod panel posted and pinned in this channel!' });
    logger.info('/setup-mod-panel run by ' + interaction.user.tag);
  } catch (err) {
    logger.error('/setup-mod-panel failed:', { error: err.message });
    await interaction.editReply({ content: 'Failed: ' + err.message });
  }
}

async function cmd_editConfig(interaction) {
  if (!interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) {
    return interaction.reply({ content: 'Administrator permission required.', flags: MessageFlags.Ephemeral });
  }
  const config = getGuildConfig(interaction.guildId);
  if (!config) {
    return interaction.reply({ content: 'Guild config not found.', flags: MessageFlags.Ephemeral });
  }
  await interaction.showModal(components.buildEditConfigModal(interaction.guildId, config));
}

async function modal_saveConfig(interaction, parts) {
  const guildId = parts[3];

  if (!interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) {
    return interaction.reply({ content: 'Administrator permission required.', flags: MessageFlags.Ephemeral });
  }

  const overrides = {
    welcomeTitle:       interaction.fields.getTextInputValue('welcomeTitle').trim(),
    welcomeDescription: interaction.fields.getTextInputValue('welcomeDescription').trim(),
    rulesTitle:         interaction.fields.getTextInputValue('rulesTitle').trim(),
    rulesText:          interaction.fields.getTextInputValue('rulesText').trim(),
  };

  await settingsRepo.saveConfigOverrides(guildId, overrides);
  applyConfigOverrides(guildId, overrides);

  await interaction.reply({
    embeds: [{
      color:       0x57F287,
      title:       '✅ Config Updated',
      description: 'Welcome message and rules text updated successfully. Changes are live immediately.',
      fields: [
        { name: 'Welcome Title',    value: overrides.welcomeTitle,   inline: false },
        { name: 'Rules Title',      value: overrides.rulesTitle,     inline: false },
      ],
    }],
    flags: MessageFlags.Ephemeral,
  });

  logger.info(`/edit-config used by ${interaction.user.tag} in guild ${guildId}`);
}

async function cmd_reloadConfig(interaction) {
  if (!interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) {
    return interaction.reply({ content: 'Administrator permission required.', flags: MessageFlags.Ephemeral });
  }

  const { reloadGuildConfig } = require('../config/configManager');
  const result = reloadGuildConfig(interaction.guildId);

  await interaction.reply({
    content: result
      ? 'Config reloaded for ' + interaction.guildId + '. New settings are now active.'
      : 'No config file found for this guild.',
    flags: MessageFlags.Ephemeral,
  });
}

async function cmd_cleanupLeft(interaction, guildId) {
  if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageRoles) &&
      !interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) {
    return interaction.reply({ content: 'This action is for moderators only.', flags: MessageFlags.Ephemeral });
  }

  const isButton = interaction.isButton();
  if (isButton) await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  else           await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  const guild   = interaction.guild;
  const userIds = await memberRepo.getAllUnverifiedUserIds(guildId);

  if (userIds.length === 0) {
    return interaction.editReply({ content: '✅ No unverified members in DB to check.' });
  }

  const CHUNK    = 100;
  const presentIds = new Set();
  for (let i = 0; i < userIds.length; i += CHUNK) {
    const chunk   = userIds.slice(i, i + CHUNK);
    const fetched = await guild.members.fetch({ user: chunk }).catch(() => new Map());
    fetched.forEach((_, id) => presentIds.add(id));
  }

  const leftIds = userIds.filter(id => !presentIds.has(id));
  await Promise.all(leftIds.map(id => memberRepo.updateMemberStatus(id, guildId, 'LEFT_UNVERIFIED')));

  logger.info(`Cleanup-left: marked ${leftIds.length}/${userIds.length} as LEFT_UNVERIFIED in guild ${guildId}`);

  await interaction.editReply({
    content: [
      `🧹 **Cleanup complete!**`,
      ``,
      `📋 Checked **${userIds.length}** unverified members in DB`,
      `🚪 **${leftIds.length}** marked as LEFT_UNVERIFIED — these people left the server without completing verification. They won't show in the unverified count anymore and won't receive reminders.`,
      `👥 **${userIds.length - leftIds.length}** still in server — genuinely unverified members who need attention.`,
      ``,
      `Refresh the panel to see the updated count.`,
    ].join('\n'),
  });
}

async function panel_fixDesync(interaction, guildId) {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  try {
    const config = getGuildConfig(guildId);
    const contentRoleIds = [
      config?.roles?.travelerRoleId,
      config?.roles?.initiateRoleId,
      config?.roles?.nsfwOnlyRoleId,
    ].filter(Boolean);

    if (contentRoleIds.length === 0) {
      return interaction.editReply({ content: '❌ No verified content roles configured for this server.' });
    }

    const rows  = await memberRepo.getUnverifiedMembers(guildId);
    const guild = interaction.guild ?? interaction.client.guilds.cache.get(guildId);

    let fixed = 0, checked = 0, skipped = 0;

    for (const row of rows) {
      try {
        const discordMember = guild.members.cache.get(row.discord_user_id)
          ?? await guild.members.fetch(row.discord_user_id).catch(() => null);
        if (!discordMember) { skipped++; continue; }
        checked++;

        if (contentRoleIds.some(id => discordMember.roles.cache.has(id))) {
          await memberRepo.updateMemberStatus(row.discord_user_id, guildId, 'VERIFIED');
          fixed++;
        }
      } catch {
        skipped++;
      }
    }

    logger.info(`Fix-desync by ${interaction.user.tag} in ${guildId}: fixed=${fixed} checked=${checked} skipped=${skipped}`);
    await interaction.editReply({
      content: [
        `🔧 **Desync Fix Complete**`,
        ``,
        `📋 Checked **${checked}** DB-unverified members in server`,
        `✅ **${fixed}** already had verified Discord roles — DB corrected to VERIFIED`,
        `⏭️ **${skipped}** not found in server (run Cleanup Left for those)`,
        ``,
        fixed > 0
          ? `These members will no longer receive verification reminders.`
          : `No desynced members found — DB is already in sync!`,
      ].join('\n'),
    });
  } catch (err) {
    logger.error('Panel fix-desync failed:', { error: err.message });
    await interaction.editReply({ content: 'Failed to run desync fix.' });
  }
}

async function cmd_verifyMe(interaction) {
  const guildId = interaction.guildId;
  const userId  = interaction.user.id;
  const config  = getGuildConfig(guildId);

  if (!config) {
    return interaction.reply({ content: 'Server config not found.', flags: MessageFlags.Ephemeral });
  }

  await initState(guildId, userId);
  await updateState(guildId, userId, { step: STEPS.RULES });

  await interaction.reply({
    content:    'Verification restarted! Let\'s go from the top:',
    embeds:     [embeds.buildRulesEmbed(config)],
    components: [components.buildRulesButtons(guildId, userId)],
    flags:      MessageFlags.Ephemeral,
  });
}
