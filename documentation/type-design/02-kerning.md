# Kerning and kerning groups

Spacing sets the everyday rhythm of a typeface through each glyph’s left and right sidebearings. **Kerning** adjusts the leftover combinations whose outer shapes still clash or leave a gap — such as `AV`, `To`, or `ry`. Good spacing comes first; kerning handles the pairs that sidebearings alone cannot solve.

Counterpunch splits kerning into two layers: **kerning groups** that share adjustments across glyphs with matching side shapes, and **kerning pairs** stored on each **station**. New fonts handle kerning groups automatically so beginners can start kerning right away, while professionals can inspect, change, rename, merge, or clear any group at any time.

## Kerning groups: left, right, LTR and RTL

Kerning every individual glyph pair does not scale. If you tighten `A` and `V`, you almost always want the same adjustment for `Á`, `À`, `Ä`, and `Å`, and if you kern `T` against `O`, the round left sides of `C`, `G`, and `Q` usually need the same value.

A **kerning group** collects glyphs whose outer contour on one side behaves the same way when paired with neighbours. Each glyph can belong to at most one **left kerning group (LKG)** and one **right kerning group (RKG)**.

Because OpenType stores kerning in logical reading order (**First** glyph followed by **Second** glyph), which visual side of a glyph participates depends on writing direction:

| Writing direction | First glyph in pair | Second glyph in pair |
| --- | --- | --- |
| **Left-to-right (LTR)** — Latin, Cyrillic, Greek | Right side (**RKG**, blue) | Left side (**LKG**, orange) |
| **Right-to-left (RTL)** — Arabic, Hebrew | Left side (**LKG**, orange) | Right side (**RKG**, blue) |

In cursive writing scripts such as Arabic, letters only kern across **non-joining** boundaries:

- **Isolated forms** (`reh-ar`, `alef-ar`) are open on both sides and carry both a left group and a right group.
- **Final forms** (`reh-ar.fina`, `beh-ar.fina`) join cursively on the right and are free on the left, so they carry a **left group only** (shared with the isolated form of the same skeleton).
- **Initial forms** (`beh-ar.init`, `lam-ar.init`) join cursively on the left and are free on the right, so they carry a **right group only**.
- **Medial forms** (`beh-ar.medi`) join cursively on both sides and stay **ungrouped**.

## Automatic kerning groups

New fonts created in Counterpunch start with **Automatic kerning groups** turned on. Imported `.glyphs`, `.ufo`, and `.designspace` fonts start with it turned off so your existing kerning groups are never changed when you open a file.

When automatic kerning groups are on, Counterpunch assigns groups from two sources:

1. **Writing-script skills:** The Latin, Cyrillic, Greek, and Arabic skills store their canonical kerning groups inside each skill’s bundled `.babelfont` font, verified against common conventions across hundreds of real typefaces. Matching works by glyph name, Unicode codepoint, and Unicode decomposition, so it works whether a glyph is named `A` or `A-lat`.
2. **Automatic composites:** Any component-only glyph with **Auto Align** turned on inherits its left group from its first base component and its right group from its last base component, ignoring attached marks. For example, `Á` inherits both sides from `A`, while a ligature like `Æ` inherits its left side from `A` and its right side from `E`.

Skills also infer groups automatically for variants — reading existing OpenType feature code first (before conversion) and falling back to glyph-name suffixes — without needing every glyph listed by hand:

- **Small caps and all-caps forms** (`.sc`/`.smcp`/`c2sc`, `.pc`/`.pcap`, `.case`/`case`, `.osf`/`onum`, `.titl`) get their own dedicated namespaces (`<group>.sc`, `<group>.case`, `<group>.osf`, and so on) so all-caps punctuation and small caps never collide with default-height kerning.
- **Tabular, mini-scale, and mirrored glyphs** (`.tf`, `.tosf`, `tnum` targets, tabular default figures, `.sups`, `.subs`, `.numr`, `.dnom`, `.ordn`, `.rtlm`) stay **ungrouped** so tabular columns never lose alignment and scaled or mirrored glyphs never inherit full-size groups.
- **Contextual Arabic connections** inherit from their base character and positional form. For example, `reh-ar.fina.conn-high1-2` keeps `reh-ar` on the left and stays ungrouped on the right, `lam-ar.init.conn-hah-1` keeps `lam-ar.init` on the right, and `behDotless-ar.medi.conn-high1-1` stays ungrouped on both sides.
- **Stylistic and custom suffixes** (such as `A.ss01`, `Ograve.alt`, `reh-ar.fina.swash`, or `zain-ar.fina.alt`) inherit from their base character and positional form by default. If a stylistic alternate has a different outer silhouette — such as a wide swash tail or a single-story `a.ss01` — change or clear that side directly in the property panel.

### When automatic assignment runs

Once a font is in automatic mode, Counterpunch never silently runs a whole-font pass over your work. Automatic assignment only runs in targeted moments:

- **Adding a glyph or changing automatic components:** New glyphs receive their skill or composite groups automatically, filling only empty sides.
- **Changing a base glyph’s group:** If you move `A` from `@A` to `@A_wide`, every automatic composite of `A` that still belonged to `@A` follows `A` into `@A_wide` in the same undo step.
- **Explicit whole-font actions:** Running **Font → Convert to Counterpunch** or clicking **Fill missing** in the Kerning Editor runs across the font on demand.

Editing outlines, moving points, adjusting anchors, or changing sidebearings never re-assigns a kerning group you have cleared.

## Manual overrides

Any edit you make to a glyph’s kerning group — switching it to another group, creating a new group, or removing it so the side stays ungrouped — is immediately a valid manual override. Counterpunch writes **no per-glyph override flags** into your font file; the kerning group data itself is the only source of truth.

To show what is still automatic in the interface, Counterpunch compares each glyph’s current group against what its automatic composite base or active writing-script skill would assign:

- **Automatic chip:** Shown with a dashed border and a `sync` icon. Hovering over it explains its source (for example, “Automatic from skill” or “Automatic from ‘A’”).
- **Manual override chip:** Shown with a solid border whenever the glyph’s group differs from the automatic default (or when a side was cleared even though an automatic group exists). Opening its popover offers **Reset to automatic** to restore the computed group.
- **Diverged composites stay put:** If you move `Aacute` to its own custom group (or clear it) and later move `A` to a different group, `Agrave` and `Adieresis` follow `A` while `Aacute` stays where you put it.

If you later want to re-apply Counterpunch’s automatic groups across the whole font, run **Font → Convert to Counterpunch** again. Choosing **Replace existing groups** overrides manual changes across the font and migrates matching kerning pairs.

## Inspecting and editing groups in the property panel

The same kerning-group chips appear in three places: **text mode** (First and Second of the pair at the text cursor), **outline edit view** (LKG and RKG of the active glyph), and **Glyph Overview** (LKG and RKG of the selected glyphs).

- Click **`+`** to assign a group when a glyph has none on that side. In a multi-glyph Overview selection where some glyphs already have a group and others do not, `+` fills only the empty glyphs.
- Click any group chip in outline edit view or Overview — or **right-click** any group chip in text mode — to open the inline kerning-group popover.
- From the popover you can filter and switch to an existing group, type a new name to create one, inspect all current members, **Select members in Overview**, **Rename** the group across every LTR and RTL pair, **Remove** the glyph from the group, or choose **Reset to automatic**.

## Kerning pairs and exceptions in text mode

Kerning values live on **stations**, not on free drawings or interpolated views. Sit on a station before adjusting kerning; variable fonts interpolate kerning values between stations automatically.

When you place the text cursor between two glyphs in text mode (`T` or `Esc`), Counterpunch selects the most specific existing pair — a glyph-to-glyph or glyph-to-group exception if one already exists, otherwise the group-to-group pair. Click a glyph or group chip in the property panel to switch between kerning the whole group and creating a single-glyph exception.

Nudge values from the keyboard without taking your eyes off the words: `Alt/Option + Left` or `Right` changes kerning by ±1 unit, holding `Shift` steps by ±10 units, and holding `Shift + Cmd/Ctrl` steps by ±100 units. See [Text-mode kerning](../editor/06-text-mode-kerning.md) for the full text-mode workflow.

## Managing pairs and groups across the font

Open **Font → Kerning Editor…** to review and edit kerning across every station in one window:

- **Pairs view** shows all kerning pairs in a table with one column per station. Opening it from text mode jumps straight to the pair under your cursor.
- **Groups view** lists all left (**LKG**) and right (**RKG**) kerning groups alongside ungrouped glyphs. From here you can remove members, select a group’s members in Overview, **Rename** a group (rewriting all referencing LTR and RTL pairs), **Merge** one group into another (combining members and migrating non-conflicting pairs), or **Delete** a group.
- **Automatic groups** in the header turns Counterpunch-managed kerning groups on or off for the font. Turning it on fills only missing groups and leaves existing ones intact.
- **Clean up pairs** scans every station and promotes unambiguous direct glyph pairs into group pairs while removing redundant exceptions whose value already matches their group pair.

## Onboarding an existing font

To adopt automatic kerning groups on an imported `.glyphs`, `.ufo`, or `.designspace` font, open **Font → Convert to Counterpunch** and enable **Automatic kerning groups**. Before applying anything, Counterpunch previews every group change, every migrated kerning pair, any conflict exceptions it kept to protect your spacing, and any tabular glyphs it ungrouped. Everything applies in a single undo step.

Choose between two modes:

- **Fill missing groups only:** Keeps every existing group in your font and assigns automatic groups only to glyphs that currently have none on that side.
- **Replace existing groups:** Replaces existing groups with Counterpunch’s skill and composite groups across the font, and automatically reconciles every LTR and RTL kerning pair so your rendered kerning stays intact.

## What happens to your kerning values when groups change

Changing kerning groups should never silently wipe out or shift the kerning you already drew. Whether you run **Convert to Counterpunch**, click **Reset to automatic**, or edit a group in the property panel, Counterpunch follows six simple rules:

1. **Splitting one group into two copies your kerning to both.**
   Suppose your imported font had `hyphen` and `hyphen.case` in the same `@hyphen` group, with `@hyphen : @T = -40`. When Counterpunch separates `hyphen.case` into its own `@hyphen.case` group, it keeps `@hyphen : @T = -40` **and** copies `@hyphen.case : @T = -40` to the new group. Your all-caps punctuation starts with the same kerning it had before — nothing disappears — and from then on you can adjust `hyphen.case` without affecting `hyphen`.

2. **Merging two groups with different values never silently changes your spacing.**
   Suppose your imported font had `@OldO` (containing `O`, `Oacute`, `Ograve`, `Odieresis`) with `@OldO : @J = -50`, and a separate `@OldQ` (containing `Q`) with `@OldQ : @J = -10`. When **Replace existing groups** combines them into `@O`, Counterpunch puts the majority value (`-50`) on `@O : @J` and automatically saves `Q : @J = -10` as a single-glyph exception. Every pair still renders identically to before; if you later want `Q` to share `-50`, simply delete that exception or run **Clean up pairs**.

3. **Existing glyph exceptions are never overwritten.**
   If you already had a custom exception such as `A : V = -80` or `Q : @J = -15`, group changes always leave it untouched.

4. **Custom glyphs keep their groups.**
   If a glyph has no automatic group suggestion (for example, an ornament, logo, or custom symbol), Counterpunch leaves its existing group alone — even in **Replace existing groups** mode.

5. **Tabular figures stay ungrouped so columns align.**
   Tabular glyphs (such as `zero.tf`, `one.tosf`, `tnum` targets, or default figures that are tabular) are never added to kerning groups. In **Fill missing**, Counterpunch leaves any existing group untouched; in **Replace existing groups**, it removes tabular glyphs from kerning groups and tells you how many were ungrouped in the preview.

6. **Emptied groups are cleaned up automatically.**
   When every member of an old group like `@OldA` moves into `@A`, Counterpunch migrates its pairs to `@A` and removes the leftover empty `@OldA` pairs so your kerning table stays tidy.

Related: [Text-mode kerning](../editor/06-text-mode-kerning.md), [Contextual positioning](../editor/09-contextual-positioning.md), [Sidebearing arithmetics](../editor/04-sidebearing-arithmetics.md), [Automatic composition](../editor/07-automatic-composition.md), [Designspace, stations and drawings](01-designspace.md), and [Migrating from Glyphs.app](../migrate/01-glyphs.md).
