# Cloud fonts

A **cloud font** is hosted on Counterpunch’s servers so you and invited teammates can edit the same font together in real time. Local fonts stay strictly on your computer until you explicitly choose **File → Save As… → Cloud** or open a cloud font you were invited to.

## Signing in and plan limits

You need a Counterpunch account to save or open cloud fonts. Signing in from the launcher or **Save As** sends a 6-digit code to your email — paste it right inside the dialog without leaving the editor or closing your open fonts.

How many cloud fonts someone can have, and how many glyphs each, depends on the **owner’s** plan. The [pricing page](https://counterpunch.space/pricing/) shows the current limits.

## Saving, opening, and inviting collaborators

- **Upload a font**: Choose **File → Save As…**, pick **Cloud**, and Counterpunch uploads and verifies your font before opening it live. You can always export a local backup later with **Save As → This computer**.
- **Saving**: You don’t need to save a cloud font: every edit is sent as you make it. A dot next to the font’s name means that some edits are still on their way.
- **Invite teammates**: The owner can invite up to **32 simultaneous collaborators** as either **editor** (can edit) or **viewer** (read-only). Extra linked windows in your own browser share your Main window’s connection.
- **How it stays fast**: Cloud fonts are split into three parts — **Core** (names, features, kerning, glyph list), individual **Glyphs** (so editing `a` never rewrites `b`), and **Dependencies** (how components reference each other). Each part has a **5 MiB** limit, with a warning at 75%.

## Working offline

If your internet drops while editing a cloud font, you can keep working safely:

- **First 5 minutes (yellow bar — “You’re offline”)**: Keep editing normally. Every change is saved locally in your browser (safe even across crashes) and syncs automatically when you reconnect.
- **After 5 minutes (red bar — “Editing is paused”)**: Editing pauses to prevent long offline conflicts while teammates continue working. When your connection returns, the window reloads and sends the edits you made before the pause.

### If two people edit at the same time

- Changes to **different things** (you move a point in `a`, a teammate kerns `AV`) are **both kept**.
- Changes to the **exact same thing** (same point, width, kerning pair, feature, or adding/deleting points in the same drawing) keep **one version** chosen consistently so everyone sees the exact same font. Agreeing on who edits which glyphs avoids surprises.
- When your change to a drawing’s points, contours or components was **replaced by a collaborator’s**, a notice says so and names the glyph and its stations. If you both worked on different contours, click **Combine** to keep both changes; you can undo it. Otherwise click **Copy my outline** to put your version on the clipboard, and **Show** to go to the drawing and paste it. If your change stayed in some stations and theirs in others, the notice names the stations that no longer fit each other. The notice stays until you close it.

## When a cloud font is read-only

A cloud font opens or switches to read-only if:

- you are a **viewer**, or your invite was revoked/expired
- you have been offline for more than 5 minutes
- your browser storage is full and cannot save unsent edits locally
- the server is catching up after a large burst of edits, or the editor needs an update reload

The title bar always shows your connection status (**Connected** means all local edits have reached the cloud).

## Privacy and deleting

Cloud fonts travel over HTTPS and are stored on Counterpunch’s hosting provider so live collaboration works (not end-to-end encrypted). Always export a local copy with **Save As** before deleting a cloud font. See **Help → Privacy Policy** for details.
