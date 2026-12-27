# Contextual positioning

Kerning moves two letters together or apart. **Contextual positioning** moves a glyph only when it stands between certain neighbours: a dot below that needs to slide aside before a deep `reh`, a vowel mark that collides with an ascender, or a kerning value that applies only when a third letter follows.

You set the context and move the glyph on the canvas. Counterpunch writes the rule as OpenType feature code into your font, and reads every rule back from that code. There is no second copy: rules that you or someone else wrote by hand appear in the same place.

## Finding the rules in a font

In text mode, every glyph that a rule moves has a small bar underneath. Click the bar to open the rule.

The **Positioning rules** list under **Stations** shows all of the font’s rules:

- **1 here** means that the rule acts in your current text. Click it to jump there.
- **example** means that it doesn’t. Click it to see the rule in a word where it acts. Your own text stays as it was: choose **Back to my text** to return, or **Keep as tab** to keep the example.

Counterpunch recognises `pos` lines in the `kern`, `mark` and `mkmk` features that have a context, a marked glyph and an amount. A rule that calls other lookups is listed too, but you edit it in the feature code.

## Moving a glyph

Select a rule, then do one of the following:

- Drag the round handle on the glyph. Hold `Shift` to move in one direction only.
- Press the arrow keys to move by 1 unit, or `Shift` and an arrow key to move by 10 units.
- Type a number into the panel.

Amounts belong to a **station**, like kerning. Move the axis sliders to a station before you edit; in between, the amounts interpolate.

If several rules use the same amount, Counterpunch asks whether to change all of them or only this one. **Only this rule** gives the rule an amount of its own.

## Creating a rule

1. Type a word that shows the problem and place the text cursor next to the glyph.
2. Click **Add context** in the bottom panel and choose what to move: a mark on the letter beside the cursor, or the space between the two letters.
3. Drag the glyph to where it belongs.
4. Widen the rule in the panel. Click a glyph to replace it with a class that contains it, or with a list of glyphs.

The panel shows the context in the order you see it on the canvas:

- **Before** and **After** hold the neighbours. Click **+** to add another one, as many as you need, and **✕** to remove the outermost one. A rule always keeps at least one neighbour.
- **Moves** holds the glyph or glyphs that the rule moves. A neighbour next to them can move too: click it and turn on **Moves**.
- **If another mark sits in between** decides whether the rule looks past marks that it doesn’t name, or doesn’t move the glyph then.

> Kerning groups work as classes here. Counterpunch writes the group into the feature code and updates it when the group changes.

## Checking the examples

**Examples** shows the rule at work in short words, one for each glyph that it names. Every example is shaped with your font as it is now, so a word appears only if the rule really applies in it. Click a word to open it on the canvas. If there are glyphs for which no word was found, their number is shown at the end of the row; point at it to see their names.

The word you created the rule in is saved with the rule. To replace it, open another word and choose **Use this word as example**.

## Where the code goes

| What moves                   | Feature | Position                                                                                       |
| ---------------------------- | ------- | ---------------------------------------------------------------------------------------------- |
| Marks                        | `mkmk`  | After `# Automatic Code`, because automatic mark positioning would otherwise put the mark back |
| Letters (contextual kerning) | `kern`  | Before `# Automatic Code`, in addition to the pair’s own kerning                               |

A new rule looks like this:

```fea
lookup dotbelow_ar_before_reh_ar_fina {
    # Example: بر
    lookupflag UseMarkFilteringSet [dotbelow-ar];
    pos behDotless-ar.init dotbelow-ar' <$dotbelow_ar_before_reh_ar_fina_x 0 0 0> reh-ar.fina;
} dotbelow_ar_before_reh_ar_fina;
```

`$dotbelow_ar_before_reh_ar_fina_x` is a number value: one amount for each station, stored in the font. Glyphs uses the same kind of number values in its feature code.

Click **Show code** to see the rule in **Font Info**. You can edit it there at any time.

Related: [Text-mode kerning](06-text-mode-kerning.md), [Kerning and kerning groups](../type-design/02-kerning.md), and [Keyboard shortcuts](../reference/keyboard-shortcuts.md).
