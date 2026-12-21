# Seasonal theme (🎄 Christmas)

Mod panel → **🎄 Christmas Theme** opens a card that shows what turning the theme on would change on that server, then **Turn on** / **Turn off**. It only touches the server where it is pressed, and needs **Manage Server** (it changes the icon, banner and channel names, which Manage Roles alone can't).

## What it changes

| Part | Turned on | Turned off | Needs |
|------|-----------|------------|-------|
| Bot | Nickname `🎅 …` and a santa hat on its avatar, in this server only | Original nickname and server avatar | Change Nickname (nickname only) |
| Server icon | Santa hat over the current icon (festive icon if there is none) | Original image, saved byte-for-byte | Manage Server |
| Banner | Snowfall over the current banner (festive banner if there is none) | Original image | Manage Server, boost level 2 |
| Roles | Colored roles turn red / green / gold (red→green gradients with Enhanced Role Colors); hoisted roles with no icon get 🎅 🎄 ⛄ … | Original colors and icons | Manage Roles, role below the bot; icons need boost level 2 |
| Emoji | 8 `:xmas_*:` emoji, as many as free slots allow | Removed | Create Expressions |
| Soundboard | "Jingle Bells" (4.6 s) | Removed | Create Expressions, a free slot |
| Channels | `❄・` text, `🔔・` voice, `🎄 ` categories | Original names | Manage Channels on each channel |
| Embeds | Welcome, verify panel, public intro and mod panel turn red with a `🎄 Merry Christmas •` footer | Normal colors | — |

Status colors on mod cards (approved, rejected, pending) never change.

While the theme is on, the card also has **🎨 Undo role colors** (puts roles back now and skips them on later turn-ons, until **Bring role colors back**) and a **🎅 Hat** dropdown (tilted left, straight, tilted right; tilted right is the default). Picking a style while the theme is on redraws the hat on the icon and bot avatar right away, from the saved look before the hat; with the theme off it is saved for next time. **🎅 Adjust hat** opens a live preview of the server icon with arrow, bigger/smaller and start-over buttons; nothing changes on the server until **Apply to server icon**. The position is saved per server (`guild_themes.hat_placement`) and used for the icon on later turn-ons; picking a style from the dropdown goes back to that style's own position.

If a hat change is cut off after the icon changed (for example Discord's avatar rate limit on the next step), the icon's new hash is saved first. For older runs, the bot checks the audit log (needs **View Audit Log**) to recognise an icon it set itself.

## Safety rules

- Every original value is written to `guild_themes.snapshot` (images to `guild_theme_blobs`) **before** it is changed, and saved as the run goes. If the bot restarts mid-run, the theme shows as ON and Turn off undoes whatever was recorded.
- Turn off only restores values that still hold what the theme set. A name, color or image a mod changed by hand meanwhile is kept, and the result says so.
- A part that fails on turn-off stays in the snapshot and the theme stays ON, so pressing Turn off again retries only what's left.
- Discord allows 2 renames per channel per 10 minutes. Turning off within 10 minutes of turning on still works, but the channel names come back slowly; the card warns about this.
- Each run's result is posted to the log channel too, because a long run can outlive the 15-minute interaction token.

Adding another theme: copy `src/theme/christmasPack.js`, change the values and assets, and register it in `src/theme/packs.js`.

Asset sources and licenses: `assets/theme/christmas/CREDITS.md`.
