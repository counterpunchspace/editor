# Sidebearing arithmetics

**Sidebearings** are the white space on the left (**LSB**) and right (**RSB**) of a glyph. Instead of typing the same spacing numbers into dozens of similar letters (such as `n`, `h`, `m`, and `u`), you can link them with **sidebearing formulas** (metrics keys). When you adjust the source glyph, every linked glyph updates automatically.

![Updating the left sidebearing of n automatically updates the linked glyph h with formula =n](images/sidebearing-formula.webp)

## Where to edit

With nothing selected on the canvas, the Editor property panel shows **LSB**, **RSB**, and kerning-group chips (**LKG** in orange on the left, **RKG** in blue on the right). Overview shows the same fields at the bottom.

- Type a plain number or a formula into LSB or RSB.
- The resolved numeric result always appears next to the formula, so you can see both `=n+10` and the actual number applied.
- Clearing the field removes the formula.
- In cloud fonts, left sidebearing edits and horizontal whole-drawing moves sync as a compact drawing offset rather than rewriting every node and anchor, so one collaborator’s spacing tweak merges cleanly with another collaborator’s point edits.

## Formula syntax

Spaces are not allowed inside formulas.

### 1. Plain numbers (no formula)

Typing a number (`40`, `-15`, `+20`) sets that sidebearing once and **clears** any existing formula.

### 2. Glyph-wide (`=`) vs. drawing-local (`==`)

- **`=`** applies to **every drawing** of the glyph across all stations (for example, `=n`).
- **`==`** applies **only to the current drawing** (for example, `==n+10`). Use `==` when one station needs an exception to the glyph’s usual rule.

### 3. Pinned numbers (`=40`, `=+10`, `=-15`)

- **On a normal drawing**: `=40`, `=+40`, or `=-20` pins the sidebearing to that exact number so it stays fixed even after you edit the outline.
- **On a fully automatic composite drawing** (such as an accented letter like `ä`): signed formulas (`=+10`, `=-15`, `==+10`, `==-15`) act as an **offset** added to the base glyph’s spacing. Automatic composites only accept this signed offset form.

### 4. Referencing another glyph

Copy another glyph’s sidebearing (the leading `=` is optional for glyph names, so `n` and `=n` mean the same thing):

| Formula | What it does |
| --- | --- |
| `=n` or `n` | Uses the same sidebearing as `n`. |
| `=H+20`, `=o-10` | Adds or subtracts a value from the referenced sidebearing. |
| `=H*2`, `=n/2` | Multiplies or divides the referenced sidebearing. |
| `=\|n`, `=\|H-10` | **Mirrors**: uses the *opposite* side of `n` or `H` (LSB reads RSB, RSB reads LSB). |
| `=\|` | Mirrors the opposite side of **this same glyph** (great for symmetrical letters like `H` or `O`). |
| `=c@200` | Measures the outline at height `y = 200` and matches `c`’s optical spacing at that height. |
| `=\|c@200+15` | Combines mirror, height measurement, and arithmetic (`+`, `-`, `*`, or `/`). |

Any reference can use `==` instead of `=` to make it drawing-local (such as `==|H-10` or `==c@200`).

## Errors and best practices

If a formula cannot be calculated — unknown glyph name, division by zero, a height that misses the outline, or a circular reference — the field highlights as invalid until you fix it.

**A clean spacing strategy:**

1. Space a small core set of base letters by hand (`H`, `O`, `n`, `o`).
2. Link matching shapes to them with `=` formulas (`h` left = `=n`, `d` left = `=o`, `O` right = `=|`).
3. Use `==` only when a single weight or width needs an exception, and `@height` when alignment depends on a specific vertical slice.
4. Leave automatic accented glyphs blank unless you need a signed `=+` / `=-` tweak — they inherit their base letter’s spacing automatically.

Related: [Glyph editor](01-glyph-editor.md), [Automatic composition](07-automatic-composition.md), and [Axes and stations](03-axes-stations.md).
