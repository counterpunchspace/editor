# Contextual positioning

Kerning moves two letters together or apart. **Contextual positioning** moves a glyph only when it stands between certain neighbours: a dot below that needs to slide aside before a deep `reh`, a vowel mark that collides with an ascender, or a kerning value that applies only when a third letter follows.

You set the context and move the glyph on the canvas. Counterpunch writes the rule as OpenType feature code into your font, and reads every rule back from that code. There is no second copy: rules that you or someone else wrote by hand appear in the same place.

## Finding the rules in a font

In text mode, every glyph that a rule moves has a small bar underneath. Click the bar to open the rule.

The **Positioning rules** list under **Stations** shows all of the font’s rules:

- **1 here** means that the rule acts in your current text. Click it to jump there.
- **example** means that it doesn’t. Click it to see the rule in a word where it acts. Your own text stays as it was: choose **Back to my text** to return, or **Keep as tab** to keep the example.

Counterpunch recognises `pos` lines in the `kern`, `mark` and `mkmk` features that have a context, a marked glyph and an amount. A rule that calls other lookups is listed too, but you edit it in the feature code.

## Reading the colors

When you select a rule, its glyphs take the colors of the panel:

- **Purple** glyphs move. In a kerning rule, that’s the letter after the space that changes: it moves, and the rest of the line moves with it.
- **Orange** and **blue** glyphs are the context, in the colors of **Before** and **After**.
- Glyphs in the normal text color play no part in the rule, such as another mark in between that the rule ignores.

The bars, the handle and its line are a darker purple.

## Moving a glyph

Select a rule, then do one of the following:

- Drag the round handle on the glyph. Hold `Shift` to move in one direction only.
- Press the arrow keys to move by 1 unit, or `Shift` and an arrow key to move by 10 units.
- Type a number into the panel.

Amounts belong to a **station**, like kerning. Move the axis sliders to a station before you edit; in between, the amounts interpolate.

If several rules use the same amount, Counterpunch asks whether to change all of them or only this one. **Only this rule** gives the rule an amount of its own.

## Creating a rule

1. Type a word that shows the problem and place the text cursor next to the glyph.
2. Click **Add context** in the bottom panel. It shows a picture of every rule you can start here, in the colors described above. You can move the cursor while the pictures are open, and they follow it. Click one:
    - **Move** a mark, such as a dot or a vowel mark, on a letter beside the cursor. There is a picture for the letter before it and one for the letter after it, for example a kasra on an alef that follows a reh.
    - **Kern** the two letters beside the cursor. The second letter moves, and all that follows moves with it.
    - **Move only** one letter. Its neighbours stay in place, so one space gets smaller and the other one larger. In L’A, this moves the apostrophe without moving the A. Joined letters, such as Arabic medial forms, don’t have this option.
3. Drag the glyph to where it belongs.
4. Widen the rule in the panel. Click a glyph to replace it with a class that contains it, or with a list of glyphs.

If a rule already does the same for exactly the glyphs at the cursor, its picture says so, and a click opens that rule instead of making a second one.

If a rule covers these glyphs through a class or a list, the picture offers two buttons:

- **Open rule** opens it. What you change applies to all of its glyphs.
- **New rule for these glyphs** makes an exception. It starts with the amounts of the existing rule and replaces it wherever both match. You can then give it classes of its own.

Such rules stand in one lookup, where the first one that matches applies. They share the setting **Other marks in between**.

The panel shows the context in the order you see it on the canvas:

- **Before** and **After** hold the neighbours. Click **+** to add another one, as many as you need, and **✕** to remove the outermost one. A rule always keeps at least one neighbour.
- **Moves** holds the glyph or glyphs that the rule moves. A neighbour next to them can move too: click it and turn on **Moves**.
- **Other marks in between** decides what happens when a mark that the rule doesn’t name sits between its glyphs. **Ignore** applies the rule as if the mark weren’t there. **Block the rule** leaves the glyph where it is.

> Kerning groups work as classes here and have the same names as in the kerning panel, such as `@A`. In the feature code, Counterpunch writes the group as a class such as `@kern_second_A`, because a first and a second group can share a name. It updates the class when the group changes.

### Giving an ignored mark its own rule

A rule that moves the kasra on an alef after a reh also acts when the reh has a kasra of its own: in مراِ and مرِاِ alike. That first kasra is ignored. It stays in the normal text color on the canvas and has a dashed outline in the panel.

If the glyph needs a different amount there, click the ignored mark on the canvas or in the panel and choose **Make it part of the rule**. This adds a rule that names the mark. It starts with the same amounts and applies instead of the first rule wherever the mark is present.

## Checking the examples

**Examples** shows the rule at work in short words, one for each glyph that it names. Every example is shaped with your font as it is now, so a word appears only if the rule really applies in it. Click a word to open it on the canvas. If there are glyphs for which no word was found, their number is shown at the end of the row; point at it to see their names.

The word you created the rule in is saved with the rule. To replace it, open another word and choose **Use this word as example**.

## Where the code goes

| What moves                   | Feature | Position                                                                                       |
| ---------------------------- | ------- | ---------------------------------------------------------------------------------------------- |
| Marks                        | `mkmk`  | After `# Automatic Code`, because automatic mark positioning would otherwise put the mark back |
| Letters (contextual kerning) | `kern`  | Before `# Automatic Code`, in addition to the pair’s own kerning                               |
| Letters by themselves        | `kern`  | Before `# Automatic Code`, as a shift that leaves the letter’s width unchanged                 |

A new rule looks like this:

```fea
lookup dotbelow_ar_before_reh_ar_fina {
    # Example: بر
    lookupflag UseMarkFilteringSet [dotbelow-ar];
    pos behDotless-ar.init dotbelow-ar' <$dotbelow_ar_before_reh_ar_fina_x 0 0 0> reh-ar.fina;
} dotbelow_ar_before_reh_ar_fina;
```

`$dotbelow_ar_before_reh_ar_fina_x` is a number value: one amount for each station, stored in the font. Glyphs uses the same kind of number values in its feature code.

A rule that ignores other marks can need several `pos` lines, because OpenType can’t skip a mark in one place and move the same mark in another. The kasra on an alef after a reh looks like this:

```fea
lookup kasra_ar_after_alef_ar_short {
    # Example: مراِ
    lookupflag UseMarkFilteringSet [kasra-ar];
    pos reh-ar.fina alef-ar.short kasra-ar' <0 $kasra_ar_after_alef_ar_short_y 0 0>;
    pos reh-ar.fina kasra-ar alef-ar.short kasra-ar' <0 $kasra_ar_after_alef_ar_short_y 0 0>;
} kasra_ar_after_alef_ar_short;
```

Counterpunch reads such lines as one rule if they stand directly below each other, differ only by the ignored marks and use the same amounts, also if you wrote them yourself. If you change only one of them, or put an empty line between them, they become separate rules. Each further letter in **Before** or **After** needs more lines, so Counterpunch writes nine at most. With many letters, a mark on the letters farthest away then still blocks the rule, and the panel says so. If a rule from the font lacks these lines, the setting says **Ignore, except …**; choose **Ignore** to add them.

Click **Show code** to see the rule in **Font Info**. You can edit it there at any time.

Related: [Text-mode kerning](06-text-mode-kerning.md), [Kerning and kerning groups](../type-design/02-kerning.md), and [Keyboard shortcuts](../reference/keyboard-shortcuts.md).
