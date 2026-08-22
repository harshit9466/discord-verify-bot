# Message Purge Feature — Design Plan

**Status:** Draft — for discussion
**Author:** Planning session with Claude
**Affected components (new):** `src/deploy-commands.js`, `src/events/interactionCreate.js`, `src/db/settingsRepository.js`, `src/db/eventRepository.js`, `src/utils/embeds.js`, `src/utils/components.js`
**Affected components (existing, no change needed):** `src/db/connection.js` (only additive columns if we persist config), `src/index.js` (only if we enable Message Content intent — see Open Questions)

---

## 1. Goal

Add message-deletion ("purge") capability with three tiers of access, matching what was asked for:

1. **Self-service** — any member can delete a set number of *their own* messages, in one channel or across all channels.
2. **Moderator/Admin** — a configurable role (or Administrator/Manage Messages holders) can delete *anyone's* messages, including the bot's own messages, with the same channel-scoping options.
3. **Targeted bot cleanup** — mods can delete only bot messages that match a keyword/substring (e.g. a user ID embedded in a log line), without touching anything else.

Plus a set of "good fit" extras brainstormed in §6, flagged as proposed rather than committed.

---

## 2. Current bot context (why this matters for the design)

- **Single-router architecture.** All slash commands are dispatched from one `handleSlashCommand()` switch in [interactionCreate.js](../src/events/interactionCreate.js), each with its own `cmd_xxx` handler function. No `commands/` folder — purge commands should follow this same pattern for consistency, not introduce a new structure.
- **Permission pattern already established:** every mod-only action checks
  `interaction.memberPermissions?.has(PermissionFlagsBits.ManageRoles) || .has(PermissionFlagsBits.Administrator)`
  at the top of the handler (defense-in-depth on top of `.setDefaultMemberPermissions()` on the command itself). Purge should follow the same shape, but gate on **Manage Messages** (the correct Discord permission for deleting messages) instead of Manage Roles, plus support a configurable extra role (see §5).
- **Two config layers exist today:**
  - `guild-configs/{guildId}.json` — committed to git, edited by hand, holds static IDs (roles, channels).
  - `guild_settings` table in Postgres (via `settingsRepository.js`) — holds anything the bot writes to *at runtime* (e.g. `modsRoleId`, panel message IDs), because **Railway's filesystem is ephemeral on redeploy** — any `fs.writeFileSync()` to the JSON config is lost on the next deploy. This is called out explicitly in the existing code comments.
  - **Implication:** if mods configure the "purge role" through a Discord command (not by hand-editing a JSON file and redeploying), that setting **must** go into `guild_settings`, following the exact pattern `panel_saveModsRole()` already uses.
- **No `ManageMessages` permission check exists anywhere yet**, and the bot's Discord role may not currently have Manage Messages granted in the server. This is a hard prerequisite — see §7.
- **Gateway intents currently enabled:** `Guilds`, `GuildMembers`, `DirectMessages`. **No `GuildMessages` or `MessageContent` intent.** This affects the keyword-filter feature — see §7.
- **discord.js v14.26.4**, Postgres via `pg`, Winston logging to `logs/`.

---

## 3. Feature A — Self-service delete (`/delete-my-messages`)

Any member can run this. No special permission needed on the Discord side to *request* it — but the **bot** still needs Manage Messages to execute it (Discord doesn't let a bot delete messages, even a user's own, without that permission — see §7.1).

**Proposed options:**

| Option | Type | Required | Notes |
|---|---|---|---|
| `amount` | integer | yes | 1–100 for a single channel. |
| `channel` | channel | no | Defaults to the channel the command was run in. |
| `all-channels` | boolean | no | If true, deletes up to `amount` of the user's messages from *every* text channel the bot can see, not just one. Capped — see §8. |

**Explicitly restricted to the invoking user's own `author.id`** — no `user` option on this command, by design, so it can never be repurposed to delete someone else's messages.

---

## 4. Feature B — Moderator/Admin purge (`/purge`)

Gated by permission (§5). Can delete anyone's messages, including the bot's own.

**Proposed options** (all optional except `amount`, so a bare `/purge amount:20` just wipes the last 20 messages in the current channel regardless of author — standard "purge bot" behavior):

| Option | Type | Notes |
|---|---|---|
| `amount` | integer, required | 1–100 per channel scanned. |
| `user` | user, optional | Only delete messages from this specific member. |
| `bots-only` | boolean, optional | Only delete messages where `message.author.bot === true`. |
| `contains` | string, optional | Only delete messages whose content includes this text (case-insensitive substring match). See §7.2 for the important caveat on whose messages this can actually filter. |
| `channel` | channel, optional | Defaults to current channel. |
| `all-channels` | boolean, optional | Same semantics as Feature A, but scans every channel instead of one. |
| `exclude-pinned` | boolean, optional, default `true` | Skip pinned messages unless explicitly overridden. |

**Feature C (targeted bot cleanup) is not a separate command** — it's `/purge bots-only:true contains:"<keyword or user ID>"`. Reusing `/purge` avoids command proliferation and because the bot can *always* read its own message content (see §7.2), this combination works reliably today with zero intent changes. Example: wiping every "✅ Verified: ... " log line that mentions a specific user ID from the log channel.

---

## 5. Permission model

Matches how `modsRoleId` already works for DM-ping preferences — reuse the same mechanism instead of inventing a new one (Architecture-First: don't build a second config system for the same shape of problem).

```
canPurge(member) =
     member.permissions.has(Administrator)
  OR member.permissions.has(ManageMessages)
  OR (guildSettings.purgeRoleId is set AND member.roles.cache.has(purgeRoleId))
```

- `purgeRoleId` stored in `guild_settings.settings` JSONB (new key, alongside the existing `modsRoleId`), set via a new mod-panel action or a small `/purge-config role:<@role>` admin command — mirrors `panel_setModsRole` / `panel_saveModsRole`.
- `/purge`'s Discord-level `.setDefaultMemberPermissions()` should be set to Manage Messages (so it's hidden from members without any relevant permission by default), with the runtime check above as the actual source of truth — same defense-in-depth pattern used everywhere else in this bot.
- `/delete-my-messages` has no `.setDefaultMemberPermissions()` restriction — it's for everyone.

---

## 6. Additional features worth considering (proposed, not committed)

These are the kinds of things purpose-built moderation bots (Dyno, MEE6, Carl-bot) include for exactly this feature, flagged here so we can decide what's in scope for v1 vs. later:

1. **Confirmation step for large/destructive runs.** `all-channels:true` or `amount` above some threshold (e.g. 50) shows a "⚠️ This will scan N channels and may delete up to M messages — Confirm / Cancel" button before doing anything. Strongly recommended given this is an irreversible action — matches the spirit of the safety rules governing destructive actions in general.
2. **Dry-run / preview mode.** A `preview:true` flag (or always-on for `all-channels`) that reports "would delete 43 messages across 6 channels" without actually deleting, so mods can sanity-check filters before committing.
3. **Audit trail.** Log every purge to the `events` table (`event_type: 'MESSAGE_PURGE'`, `triggered_by`, `notes` describing filters + count) — this table and pattern already exist (`eventRepo.logEvent`, used today for VERIFIED/REJECTED/KICKED). Also post a one-line summary to `logChannelId`, same as every other mod action in this bot.
4. **Protected channels list.** A configured set of channel IDs (e.g. mod queue, verification log) that `all-channels` purges skip by default, to prevent an admin fat-fingering `/purge all-channels:true amount:100` and wiping the audit trail along with everything else.
5. **Age filter.** `older-than` / `newer-than` (in hours/days) — useful for "clean up anything from before last week" without needing an exact count. Also ties directly into the 14-day bulk-delete boundary (§7.3) — could auto-warn "N of these messages are older than 14 days and will be deleted one-by-one, which is slower."
6. **Rate-limit-safe batching with progress feedback.** For `all-channels` runs that could take a while, `deferReply()` immediately and periodically `editReply()` with progress ("Scanned 8/23 channels, 340 deleted so far…") rather than going silent until the end.
7. **Per-moderator cooldown.** A short cooldown (e.g. 10s) on `/purge` to prevent accidental double-submits or runaway scripts, independent of Discord's own rate limits.
8. **Cap on `all-channels` scope.** Hard limits on max channels scanned per invocation and max total messages deleted per invocation (see §8) — prevents one command from turning into a multi-minute operation that outlives the interaction token or trips Discord's global rate limit.

None of these are required for a working v1 — flagging them so we can explicitly choose what's in vs. deferred, rather than discovering the gap after building.

---

## 7. Technical constraints (Discord API — non-negotiable, not design choices)

### 7.1 The bot needs Manage Messages, always — even for self-delete

Discord's permission check for message deletion is based on **the bot's own** permissions in the channel, never the requesting user's. This is true even when a user is asking to delete their *own* message. So:

> **Deployment prerequisite:** the bot's role must be granted **Manage Messages** in every channel where purge/self-delete should work. Without this, both `/delete-my-messages` and `/purge` will fail with a 403, regardless of who's asking.

This needs to be called out clearly since it's easy to assume "deleting your own message needs no special permission" (true for a human in the Discord client, not true for a bot acting via the API).

### 7.2 Message Content — what `contains` can and can't see

The bot currently has **no `MessageContent` gateway intent** (privileged, must be toggled in the Discord Developer Portal). Without it:

- The bot's **own** messages are always fully visible (content, embeds, etc.) — no intent needed. So `bots-only:true contains:"..."` works today with zero changes.
- **Other users'** message content comes back **empty** unless the message is a DM, mentions the bot, or the intent is enabled. So `contains` filtering on regular user messages **will silently match nothing** until `MessageContent` is enabled.

**Decision needed (§9):** do we want to request the `MessageContent` privileged intent (Developer Portal toggle + one line in `src/index.js`'s `GatewayIntentBits` array) to make `contains` work on user messages too, or ship `contains` as bot-messages-only for now? Given the stated use case ("give a keyword, only those ones get deleted") is specifically about bot messages, my recommendation is to **not** request the intent yet — ship keyword-filtering scoped to bot messages, which needs no new permissions and already covers the described use case.

### 7.3 Bulk delete only covers messages under 14 days old

- `channel.bulkDelete(messageIds, filterOld)` deletes 2–100 messages in one call, but the Discord API rejects any message older than 14 days.
- Passing `true` as the second argument makes it silently skip too-old messages instead of throwing — recommended.
- Messages older than 14 days must be deleted one at a time (`message.delete()`), which is far slower and much more rate-limit-sensitive. For v1, recommend: bulk-delete what qualifies, report how many were skipped as "too old for bulk delete," and not attempt the slow single-delete path automatically — a mod who genuinely needs that can be told the count and decide.

### 7.4 `all-channels` cost

Scanning every channel means, per channel: fetch up to 100 messages, filter, bulk-delete matches, repeat if `amount` requires more than one page. On a server with dozens of channels this is a lot of REST calls in a short window. Needs explicit caps (see §8) and should run inside a `deferReply()`/`editReply()` flow since it won't finish within Discord's ~3 second initial-response window.

---

## 8. Proposed guardrails / caps

| Guardrail | Proposed value | Rationale |
|---|---|---|
| Max `amount` per channel per invocation | 100 | Matches Discord's bulk-delete page size — no reason to go higher per channel. |
| Max channels scanned per `all-channels` run | 25 (configurable?) | Bounds worst-case runtime and API call volume. |
| Max total messages deleted per invocation | 500 | Backstop even if someone sets a high `amount` across many channels. |
| Cooldown between `/purge` invocations per moderator | 10s | Cheap abuse/misfire guard. |
| `exclude-pinned` default | `true` | Prevents accidentally wiping pinned announcements during a broad purge. |

All of these should be `log()`-reported when hit ("stopped after 25 channels — N more were not scanned") rather than silently truncating, consistent with how the rest of this bot's admin tooling reports partial results (see `cmd_cleanupLeft`, `panel_fixDesync` — both report exact counts of what happened vs. what was skipped).

---

## 9. Open questions for discussion

1. **Purge role config:** confirm the `purgeRoleId` approach in §5 (DB-backed, settable via command/panel) — or would you rather it just be Administrator + Manage Messages holders only, no separate configurable role?
2. **`contains` scope:** ship keyword filtering for bot messages only (no intent change), per the recommendation in §7.2 — agree, or do you want user-message keyword filtering too (requires enabling the Message Content privileged intent)?
3. **Confirmation UI:** want the "⚠️ Confirm/Cancel" button for large/`all-channels` runs (§6.1), or is a plain ephemeral summary after the fact enough?
4. **Protected channels:** should mod queue / verification log channels be excluded from `all-channels` purges by default (§6.4)? If yes, reuse `config.channels.modQueueChannelId` / `logChannelId` as the default protected set, or make it a separate configurable list?
5. **Caps in §8:** sane as defaults, or do you want different numbers?
6. **Scope for v1:** confirm which of §6's extras (confirmation, dry-run, audit log, protected channels, age filter, progress feedback, cooldown) are in for the first pass vs. deferred to a v2.

---

## 10. Explicitly out of scope (for now)

- Deleting messages older than 14 days via the slow single-delete path (flagged in §7.3, not auto-run).
- Deleting messages in DMs (self-delete/purge scoped to guild channels only).
- Undo/restore of deleted messages (not possible via Discord API — worth stating plainly given how destructive this feature is).

---

## 11. Next steps

Once the open questions in §9 are answered, the implementation will follow this bot's existing conventions:

1. Add `purgeRoleId` support to `settingsRepository.js` (same shape as `modsRoleId`).
2. Add `/delete-my-messages` and `/purge` to `deploy-commands.js`.
3. Add `cmd_deleteMyMessages` / `cmd_purge` handlers to `interactionCreate.js`, plus a shared internal helper (e.g. `purgeMessages(guild, { channels, authorFilter, contains, amount, excludePinned })`) so both commands share the fetch/filter/bulk-delete logic instead of duplicating it.
4. Add `buildPurgeSummaryEmbed()` to `embeds.js` (matches existing embed-builder conventions).
5. Wire up audit logging via `eventRepo.logEvent` + `logChannelId` post, matching every other mod action.
6. Manual test plan: single channel/self, single channel/mod on another user, `bots-only` + `contains`, `all-channels` with the channel/message caps, a message older than 14 days to confirm graceful skip-and-report, and a permission-denied case (member without Manage Messages or the configured role).
