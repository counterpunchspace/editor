# Safety and review

Think of the AI assistant as a helper that works strictly within the permission you grant with the **pen toggle** (**Assistant editing**):

- **With editing off**, the assistant runs your font edits against an isolated copy protected by a Rust write lock so your open font, undo history, and cloud rooms stay untouched. At the end of each prompt, a compact change summary appears in the chat with **Inspect…** (to open the full Diff Panel), **Apply** (to bake the changes into your font as a single undoable step), and **Discard**. Several prompts accumulate edits until you apply or discard them, and turning editing on while staged edits are pending prompts you to **Apply**, **Discard**, or **Cancel**.
- **With editing on**, it applies font changes directly to your open font (still undoable in one step) or updates an unsaved Script Editor buffer, and it **never** saves files on its own.

## Good habits for safe editing

1. **Save first**: Press `Cmd/Ctrl+S` before asking for a wide change across many glyphs.
2. **Keep requests small**: Ask for one clear operation at a time and name the exact glyphs, stations, or ranges.
3. **Ask for a plan first**: If you are unsure, leave editing off and ask *“What would you change?”* before turning editing on.
4. **Undo immediately if needed**: Press `Cmd/Ctrl+Z` while the Assistant view is focused to revert its font changes in one step. Script Editor edits can also be reverted right from the chat or Script Editor controls.

For what data is sent, see **Help → Privacy Policy** in the editor and [Cloud fonts](../files/05-cloud-fonts.md).

Related: [AI assistant](01-ai-assistant-overview.md) and [Script editor](../python/02-script-editor-workflow.md).
