# AI assistant

The **AI assistant** (`Cmd/Ctrl+Shift+A`) helps you inspect your font, automate repetitive tasks, and write Python scripts or Overview filters — while keeping you firmly in control.

Your font files are not uploaded to the AI. The assistant only sees your prompt, a compact summary of the editor state, tool outputs, and any script buffer it reads.

![Assistant view with prompt field](images/assistant.png)

## Controlling whether the assistant can edit

The **pen button** in the Assistant title bar toggles **Assistant editing** on or off (locked once you send a prompt):

- **Off (default — safe read-only)**: The assistant can inspect your font, answer questions, and guide you through the UI, but **cannot** change your font or edit your Script Editor buffer.
- **On**: The assistant can run Python to change the open font directly, or draft/update code inside an unsaved Script Editor buffer. It **never** saves your font or runs Script Editor files behind your back.

> **Tip:** Press `Cmd/Ctrl+Z` while Assistant is focused to undo any font edit the assistant made.

## How to get great results

Ask in plain language and press `Cmd/Ctrl+Enter` (or click **Ask Assistant**):

- **Be specific**: Name the glyphs, stations, or ranges you want to touch (for example, *“Report all lowercase glyphs whose LSB is less than 20 in Regular”*).
- **Reusable scripts & filters**: Ask it to draft a script or Overview filter — it writes into the Script Editor so you can review, save, and reuse it anytime without asking the AI again.
- **One task at a time**: Save your font before broad edits, and start a fresh conversation with **`+`** when switching topics. *(Note: conversations are not saved yet when you click `+`.)*

## Account and free credits

Every free account includes **€0.50 of free assistant credits each month** so you can try it out. Paid plans add extra monthly credits.

Related: [Safety and review](02-ai-safety-and-review.md), [Subscription and usage](03-subscription-trial-and-usage.md), and [Python in Counterpunch](../python/01-python-in-counterpunch.md).
