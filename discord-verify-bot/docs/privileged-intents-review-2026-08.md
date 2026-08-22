# Discord Privileged Intents Review — Audit Log

**Status:** Submitted, awaiting Discord's decision
**Date range:** 2026-08-19 to 2026-08-22
**Owner:** Harshit (sparkle_knife)
**Trigger:** Discord notice — VerifyBot (App ID `1508187760337358858`) crossed the 10,000-user threshold, requiring review to retain its privileged Gateway Intents. Submission deadline per the Developer Portal: **2026-09-10**.

---

## 1. Summary

Discord required a formal review to let VerifyBot keep using privileged Gateway Intents past 10,000 users. This required, in order:

1. Confirming which privileged intents the bot actually uses (code audit).
2. Publishing a Privacy Policy and Terms of Service (previously missing — blocked the review form outright).
3. Adding real application-level encryption for sensitive user data, so the review's "do you encrypt data at rest?" question could be answered truthfully.
4. Producing screenshots demonstrating the verification flow, as required by the review form.
5. Submitting the review request through the Developer Portal.

**Outcome:** Request submitted and confirmed by Discord Developer Compliance — **request ID `67887447`**. Current privileged intent access is retained while the request is under review. No further action required unless Discord follows up with issues.

---

## 2. Intent audit — what the bot actually needs

Read directly from `src/index.js`:

```js
intents: [
  GatewayIntentBits.Guilds,        // not privileged
  GatewayIntentBits.GuildMembers,  // PRIVILEGED — genuinely used
  GatewayIntentBits.DirectMessages,// not privileged
],
```

- **No `MessageContent` intent** anywhere in the codebase (also independently noted in `docs/message-purge-plan.md`).
- **No `GuildPresences` intent.** The `client.user.setPresence(...)` call in `src/events/ready.js` sets the *bot's own* status text — unrelated to the Presence privileged intent, which is for reading other users' status.

**Conclusion:** only **Guild Members** needed justifying. The Developer Portal's "Request Additional Intents" form pre-checks Message Content by default for any app with legacy access to it — this was manually unchecked both times the form was filled in, since the bot doesn't use it.

Guild Members is used for:
- `GUILD_MEMBER_ADD` — assigns `@Unverified`, starts the verification flow, or auto-restores a previously-verified member's role (`src/events/guildMemberAdd.js`)
- `GUILD_MEMBER_UPDATE` — detects `pending` clearing (Discord's own Membership Screening completion) to know when it's safe to send the verification prompt (`src/events/guildMemberUpdate.js`)
- `GUILD_MEMBER_REMOVE` — cleans up in-progress verification state, logs the departure, DMs a rejoin invite to unverified leavers (`src/events/guildMemberRemove.js`)

---

## 3. Privacy Policy & Terms of Service

The Developer Portal's General Information tab had both fields empty, which blocks the intents review form. Since this repo lives inside a larger, non-public parent git repo, the pages were published to an **orphan `gh-pages` branch** (root commit, no shared history with `main`) rather than any path under `main`, so nothing from the parent repo could leak.

**Published at:**
- `https://harshit9466.github.io/discord-verify-bot/privacy-policy.html`
- `https://harshit9466.github.io/discord-verify-bot/terms-of-service.html`

**Commit:** `3772f81` — "Add privacy policy and terms of service pages"

Content reflects the actual schema (`intro`, `previousIntro`, `members`, `events` tables) as read from `src/db/*.js` at the time — not generic boilerplate. Contact for data requests: `@sparkle_knife` on Discord.

Both URLs were saved in Developer Portal → General Information (auto-saves per field, confirmed via screenshot).

---

## 4. Application-level encryption

### 4.1 Why

Railway (the bot's Postgres host) doesn't clearly document disk-level encryption for standard plans. Rather than guess on a compliance certification, application-level encryption was added directly — genuinely useful on its own merits, since `intro`/`previousIntro` hold real user-submitted PII (age, location, kinks, hard limits) collected during verification in an 18+/NSFW-context bot.

### 4.2 What changed

**New file:** `src/utils/crypto.js` — AES-256-GCM, random 12-byte IV per call, key from `ENCRYPTION_KEY` env var (64 hex chars / 32 bytes), validated at module load (fails fast if missing/malformed). Values are stored as `{ __enc: true, v: "<iv>:<tag>:<ciphertext>" }` (all base64); `decryptJsonField()` passes anything not in that shape straight through unchanged, so pre-existing plaintext rows across all 3 live servers keep reading correctly with **no data migration**.

**Modified:**
- `src/db/stateRepository.js` — `intro`/`previousIntro` (in `verification_states`) encrypted on write via `updateState()`, decrypted on read via `rowToState()`. Only these two `jsonb` fields are flagged `encrypt: true` in `FIELD_MAP`; `selectedRoles`, `editCategoryQueue`, `previousSelectedRoles` are untouched (not sensitive).
- `src/db/memberRepository.js` — same for `members.intro`: encrypted in `saveMemberOnVerify()`, decrypted in `findMember()`.
- `src/index.js` — boot-time check; if `ENCRYPTION_KEY` is missing/malformed, the bot logs the error and exits, matching the existing fail-fast pattern for `DISCORD_TOKEN`/`CLIENT_ID`/`DATABASE_URL`.
- `.env.example` — documents the new variable and how to generate it.

**Deliberately excluded** (evaluated, not encrypted):
- `members.notes` — confirmed dead column, never read or written anywhere in the code.
- `events.notes` — actively used, but `statsRepository.js`'s `getTopRejectionReasons()` does `GROUP BY notes` in SQL for a mod-facing stats feature. Non-deterministic encryption (random IV) would break that grouping. Left as plaintext (moderator-authored operational text, not applicant-submitted PII).
- `selectedRoles` / `username_history` — role-ID references and Discord usernames, not sensitive.

**No backfill script** — shipped as encrypt-going-forward only, by explicit decision, given the legacy-plaintext passthrough makes it zero-risk.

**Side fix (found while testing):** `verification_states.status` was referenced throughout `stateRepository.js` (`getState`, `initState`, `setStatus`) but was never defined in `connection.js`'s schema bootstrap — only surfaced because rebuilding the schema from scratch locally failed with `column "status" does not exist`. Production already had the column from an untracked change, so this was invisible in normal operation. Added the missing `ALTER TABLE verification_states ADD COLUMN IF NOT EXISTS status ...` line so a from-scratch schema build now works.

### 4.3 Verification performed

Run against a real local Postgres (Docker, `postgres:16`), exercising the actual repository functions end-to-end — not mocked:
1. Wrote an intro via `stateRepository.updateState()` → confirmed the raw DB column is genuine ciphertext (`{"__enc": true, "v": "..."}`) and the sensitive plaintext value never appears in the stored bytes.
2. Read it back via `getState()` → confirmed exact round-trip match to the original object.
3. Manually inserted a legacy-style plaintext row → confirmed `getState()` still reads it correctly (passthrough path).
4. Wrote/read via `memberRepository.saveMemberOnVerify()` / `findMember()` → same ciphertext + round-trip confirmation for `members.intro`.
5. Confirmed missing/wrong-format key throws a clear error at load time; confirmed decrypt failure with a wrong-but-valid-format key throws (not silently swallowed).

GitNexus impact analysis on all four modified functions (`rowToState`, `updateState`, `findMember`, `saveMemberOnVerify`) returned **LOW risk**, 0 broken execution flows both before implementation and again via `detect_changes()` on the final diff.

### 4.4 Deployment

- Branch `feat/encrypt-intro-data-at-rest`, commit `6dd605c` — "feat: encrypt sensitive verification data at rest" (includes the encryption implementation + the `status` column fix).
- A fresh **production** `ENCRYPTION_KEY` was generated (distinct from the throwaway key used for local Docker testing) and set on the Railway `discord-verify-bot` service's `production` environment variables **before** the code was deployed, with `skip_deploys` on the variable-set step so it sat inert until the merge — avoiding any crash-loop gap.
  - **The key value itself is intentionally not recorded anywhere in this repo or its docs.** It was shown once in chat when generated; the user was instructed to back it up in a password manager immediately. Losing it permanently loses access to all encrypted `intro` data — there is no recovery path.
- Branch merged into `main` directly (no PR, per explicit instruction) by the user; pushed to `origin/main`.
- Railway auto-deployed from `main` — **deployment `8033424d`, commit `6dd605c`, status `SUCCESS`** (2026-08-22 17:42:54 UTC).
- Deploy logs confirmed: `Database tables initialized successfully` (schema bootstrap including the `status` fix ran clean against production), no crypto/key errors, bot came online connected to all 3 guilds, normal operation continued immediately after (verification reminders sending).

---

## 5. Demo screenshots

The review form requires "links to screenshots and/or videos that demonstrate your use case." Captured live against one of the bot's actual production servers (Desi Sisters), using a personal test account for the applicant side and the moderator account for the review side — no other members' real data appears in any screenshot.

**Published at:** `https://harshit9466.github.io/discord-verify-bot/demo-screenshots/`
**Commits:** `27e7b28` (member-facing flow, 8 screenshots) and `6454149` (moderator review card)

Covers: welcome message → rules agreement → role picker → content preference → intro form (prompt, filled, submitted) → optional kinks step skipped → submission confirmation → **moderator review card** (full submission detail, Approve/Reject buttons, cross-server auto-verify status) — end to end, both sides of the flow.

---

## 6. Developer Portal submission

Form: **Request Additional Intents** (`/developers/applications/1508187760337358858/request-additional-intents`).

Submitted content, summarized:
- **Application description** — what the bot does, the verification flow, auto-restore-on-rejoin behavior, "used by 3 Discord communities."
- **Privileged intents requested:** Server Members Intent only. Presence and Message Content explicitly left unchecked (Message Content is pre-checked by default for legacy-access apps; unchecked both times since the bot doesn't use it).
- **Guild Members justification:** the three event handlers and why each is required (§2 above), ending with "there is no verification flow without member events."
- **Privacy Policy:** Yes, linked (§3).
- **Off-platform data storage:** Yes; not limited to 30 days (verification records persist to support the returning-member auto-restore feature); contact `@sparkle_knife` on Discord for access/deletion requests.
- **Encryption at rest:** **Yes** (§4).
- **Screenshots/video link:** the demo page (§5).
- **Acknowledgement:** checked and submitted by the user directly — this is a compliance certification made in the account owner's name, so it was never automated on their behalf.

### 6.1 First submission attempt — failed

First `Submit` click returned: *"Error submitting form. Please try again, or click here to contact support."* Network inspection showed the actual API call —
`POST https://discord.com/api/v9/applications/1508187760337358858/request-additional-intents` — returned **HTTP 401 Unauthorized**. Reproduced once on retry (same 401), confirming it was a real, repeatable auth problem rather than a one-off blip, while the page still visually showed the form fully intact and the same account logged in.

**Working theory:** logging into a different Discord account (the "Sparkle" moderator account) in another tab of the same browser session likely swapped the browser-wide auth token Discord's web client shares via local storage, silently invalidating the Developer Portal tab's session for write operations even though the page's cached UI hadn't re-rendered to reflect it.

**Fix:** hard-refreshed the Developer Portal tab (forcing a fresh session/token), then re-filled the entire form from scratch identically to the first attempt.

### 6.2 Second submission — succeeded

Resubmitted; confirmation arrived from **Discord Developer Compliance**:

> Thanks for submitting your request! We just want to confirm that we've received your request (**67887447**). If your app has Privileged Intent access now, it will retain that access while your submission is under review.

Per Discord's own note: **do not submit another request while this one is open** — doing so can cause delays.

---

## 7. Unrelated finding — App Verification (not a blocker)

While navigating the Developer Portal, a separate page (`/verification-onboarding`, "Verify your App") showed: *"Your app is missing 1 criterion and cannot be verified — Your app must belong to a Team."*

This is **Discord's separate App Verification program** (the blue "Verified App" badge), gated at **100+ servers** — explicitly stated on the page: *"In order to scale your application past 100 servers, we require your team owner to complete identity and application verification."* VerifyBot is in 3 servers. **Not applicable, no action needed.** Distinct from the privileged-intents review (§6), which is gated on user count, not server count.

---

## 8. Outstanding items

- **Awaiting Discord's decision** on request `67887447`. No further action unless they follow up.
- `ENCRYPTION_KEY` (production) must be backed up outside Railway if that hasn't been confirmed done yet — see §4.4.
- Optional, not yet built: a one-off backfill script to re-encrypt existing plaintext `intro` rows so 100% of data is ciphertext immediately rather than only new/updated rows. Deferred by explicit decision (§4.2).
- Branch `feat/encrypt-intro-data-at-rest` is fully merged into `main` and can be deleted whenever convenient; kept for now as history.
- This `docs/` directory is not yet committed to git (confirmed via `git status` at time of writing) — worth committing so this audit trail is actually preserved in repo history rather than living only on local disk.
