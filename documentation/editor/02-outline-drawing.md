# Outline drawing

Double-click any glyph on the canvas (or press `Cmd/Ctrl+Enter`) to enter outline editing. The drawing tools appear in the Editor title bar — click a tool or press its single-letter shortcut (`T`, `V`, `P`, `I`, `C`).

![Drawing tools in the Editor title bar](images/edit-tools.png)

## The drawing tools

| Tool | Shortcut | What it does |
| --- | --- | --- |
| **Text** | `T` | Leaves outline editing and returns to typing text. |
| **Select** | `V` | Selects and moves points, handles, segments, anchors, and components. Entering a glyph always starts here. |
| **Pen** | `P` | Draws new contours point by point, or continues from a selected open end. |
| **Insert** | `I` | Adds a new node onto an existing line or curve segment. |
| **Convert** | `C` | Turns a straight line segment into a curve with two handles. |
| **Cut** | *(toolbar)* | Opens a closed contour at a node, or splits an open contour into two. |

Each sticky tool does one job. Switch back to **Select** (`V`) whenever you want to move points.

## Drawing with the Pen tool (`P`)

The Pen tool lets you draw both straight lines and smooth Bézier curves without fiddling with handle retraction.

![Drawing straight lines, pulling curve handles, committing balanced curves with a single click, and closing smoothly with the Pen tool](images/pen-drawing.webp)

- **Straight lines**: Click to place corner points one after another.
- **Curves**: Click and drag to pull out a curve handle. As you move your pointer, Counterpunch shows a **live balanced-curve preview** with both handles already balanced for you.
  - **Plain click** to end the curve right there with balanced handles — your next click starts a straight line automatically, with no handle retraction needed.
  - **Click and drag** to keep curving smoothly into the next segment.
- **Smooth transitions**:
  - Pulling a curve handle out of a straight line keeps it aligned along that line’s angle (hold **`Alt/Option`** to break into a sharp corner).
  - Continuing from a curve into a straight line automatically aligns the previous curve handle so the join stays smooth. To break smoothness and go in any direction, **click the last curve node once** (a small safety zone around that node keeps the curve from jumping while you aim; if your straight line still runs within 6° of the curve, it stays smooth).
  - Click and drag an already-placed open end node to pull out a single free handle while keeping that node a corner.
- **Undo, finish, and close**:
  - Press **`Cmd/Ctrl+Z`** while drawing to step backward one point at a time without cluttering your global undo history.
  - Press **`Esc`** to stop drawing at the last placed node while staying in outline editing.
  - Click the first point of the contour to close it (with a smooth closing curve if you are curving in, including a two-node oval), or click another open end to join two contours.

While Pen is active, you can draw past the glyph’s sidebearings without accidentally clicking neighboring letters.

## Insert (`I`), Convert (`C`), and Cut

![Inserting a node snapped to a curve extremum, converting a straight segment to a curve, and cutting a contour open](images/insert-convert-cut.webp)

- **Insert (`I`)**: Hover any segment to preview the new point (circle on a curve, square on a straight line) and click to insert it. Hold **`Shift`** while inserting on a curve (`Shift` with Insert, or `Cmd/Ctrl+Shift+Click`) to snap the new node to the curve’s nearest horizontal or vertical extremum.
- **Convert (`C`)**: Click any straight segment to turn it into a cubic curve with two handles.
- **Cut**: Click an on-curve node to open a closed contour there (or split an open contour into two). Click anywhere on a segment to insert a node and cut in one step.

## Selecting, moving, and shaping

With **Select** (`V`), click a point or drag a marquee around several points, then drag to move them.

- **Selecting segments & contours**: Click the middle of a segment to select its two end nodes; double-click to select the whole contour. Hold **`Shift`** while clicking any node, segment, anchor, or component to add or remove it from the selection.
- **Stacking order & picking**: Nodes, anchors, and segments are always picked before component fills. If an anchor sits right on a node, it gets a slightly wider pick ring so you can still grab it. Right-click selected shapes and choose **Arrange** to bring them forward or send them backward.
- **Components**: Right-click a component and choose **Decompose** to convert it into editable outlines in place (this also applies to linked drawings, while background drawings stay local). See [Automatic composition](07-automatic-composition.md).
- **Measure**: Hold **`Tab`** and drag anywhere in outline mode to measure a custom distance.

## Editing curves and smooth points

Double-click any on-curve point on a curve — or press **`Enter`** with on-curve points selected — to toggle between **smooth** (circle) and **corner** (square). Open contour ends are always corners.

![Key curve-editing gestures: toggling smooth and corner, snapping handles with Shift, locking handle angle with Alt/Option, and proportional curve nudging with Cmd/Ctrl+Alt/Option](images/curve-editing.webp)

| Action | Gesture | What happens |
| --- | --- | --- |
| **Toggle smooth / corner** | Double-click node or `Enter` | Switches between smooth (aligned handles) and corner (independent handles). |
| **Lock drag to H / V** | `Shift + Drag` selection | Locks movement horizontally or vertically from where the drag started. |
| **Snap handle to H / V** | `Shift + Drag` single handle | Snaps the handle to horizontal or vertical relative to its anchor and keeps the opposite smooth handle aligned. |
| **Lock handle direction** | `Alt/Option + Drag` handle | Slides the handle along its original angle without tilting it (and stops cleanly at the anchor instead of flipping). |
| **Slide smooth node on handles** | `Alt/Option + Drag` smooth node | Slides the node along its handle axis while both handles stay fixed. |
| **Move corner without handles** | `Alt/Option + Drag` corner node | Moves the corner node freely while its handles stay put. |
| **Slide node along curve** | `Alt/Option+Shift + Drag` smooth node | Slides a smooth node along the two neighboring curves as one continuous curve (a slide badge follows the pointer). |
| **Proportional curve nudge** | `Cmd/Ctrl+Alt/Option + Drag` node(s) | Moves curve-adjacent nodes while scaling adjacent handles proportionally so curves keep their fullness (matches Glyphs). |
| **Duplicate while dragging** | `Alt/Option + Drag` contour(s) or component(s) | Duplicates complete contours or components in place (and places copies at the same offset in linked drawings). |
| **Resize box modifiers** | `Shift` / `Alt/Option` on resize handle | `Shift` scales proportionally; `Alt/Option` scales from the center. |

Moving multiple handles together (by drag or arrow keys) keeps their opposite smooth handles aligned.

## Path booleans, Strokes, and Pen paths

Select one or more paths and use the property panel for non-destructive and destructive shape tools:

- **Subtract (cutter)**: Marks a selected path as a non-destructive hole cutter (`fip001-boolean`) shown with a dashed stroke. It punches through all shapes below it in shape order while staying fully editable — in the Editor, Overview tiles, and compiled fonts.
- **Union, Difference, Intersection, Exclusion**: Appear when two or more closed paths are selected and combine them permanently (**Difference** keeps the lowest path and subtracts the others). If an operation would break compatibility across linked drawings, Counterpunch asks first.
- **Stroke**: Turns any open or closed path into a live uniform stroke (Glyphs 3 attributes) with configurable **W** / **H** (width and height), **Pos** (outside, center, inside), **Join** (miter, round, bevel), and **Start** / **End** caps. Click **Expand** to convert the live stroke into normal outlines.
- **Pen**: Turns any open or closed path into a variable-width calligraphic skeleton stroke (mutually exclusive with **Stroke**). See [Pen paths](08-pen-paths.md) for the complete guide.

## Contour direction

In Counterpunch, **outer contours run counter-clockwise** and **inner counters (holes) run clockwise** — for both cubic and quadratic curves. (TrueType `.ttf` files use the opposite direction; Counterpunch flips them automatically on import and export.)

![Outer contours run counter-clockwise and inner counters run clockwise](images/contour-direction.png)

If a contour runs the wrong way, a **QA** badge appears in the property panel. Right-click the contour and choose **Reverse path direction** to fix it, or use the **Auto QA Issues** filter in Overview to find every affected glyph at once.

## Node snapping and axis constraints

Node snapping is off by default; turn it on in **Editing View → View → Node Snapping**.

![Dragging a node with Node Snapping enabled shows orange alignment guides and red close/join targets](images/node-snapping.webp)

- When on, dragging and drawing (including pulling free curve handles) snap to all on-curve points in the glyph, neighboring glyphs, every node of the contour you are currently drawing, the drag’s starting position, glyph edges, and vertical metrics. Faint orange guides show active snaps.
- Hold **`Shift`** while drawing to constrain both the preview and the placed point to the 90° horizontal or vertical axis of the previous node (for both lines and curves).
- Open contour ends always show a **red close/join bullseye** when hovered — even when Node Snapping is off. Two nodes stacked on the exact same coordinate show a red overlap circle.

## Fast modifier shortcuts (without switching tools)

Once the tools feel familiar, you can stay on **Select** (`V`) and hold modifier keys instead of switching tools:

- **`Cmd/Ctrl`** in empty space (or on a selected open end) acts like **Pen**.
- **`Cmd/Ctrl+Click`** on a segment acts like **Insert** (add `Shift` on a curve to snap to extremes); on an on-curve node it acts like **Cut**. *(On macOS, `Ctrl+Click` opens the context menu instead.)*
- **`Alt/Option+Click`** on a straight segment acts like **Convert**.
- **Drag one open end onto another** to join or close contours.

While you hold a modifier, the matching tool lights up in the title bar. If an action isn’t possible under your pointer (such as `Alt/Option` over an already-curved segment), a small blocked badge lets you know.

Related: [Sidebearing arithmetics](04-sidebearing-arithmetics.md), [Pen paths](08-pen-paths.md), and [Keyboard shortcuts](../reference/keyboard-shortcuts.md).
