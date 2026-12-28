---
tags:
  - obssistant
  - bug
status: fixed
found: 2026-12-14
---

# Compaction summary shows at the top of the Bot Chat

When Hermes compacts the Bot Chat's context, the compaction summary and the agent's reply to it show up in the chat as if they were a real exchange. The summary appears as a long user message at the top of the chat ("[CONTEXT COMPACTION — REFERENCE ONLY] Earlier turns were compacted into the summary below…"), followed by the assistant's response to it. Compaction should happen behind the scenes: the user should keep seeing their own conversation, not Hermes' internal handoff note.

## What happens

1. Chat in the Bot Chat until Hermes compacts the context (automatically, or with `/compact`, which the plugin sends as `/compress`).
2. Hermes stores the compacted context in the session as ordinary messages: a `user` message holding the summary, and the reply that follows it.
3. Open or reload the Bot Chat. The plugin rebuilds the chat from Hermes' `session/load` replay, so the summary becomes a visible user message with the reply under it.

## Evidence

From `~/.hermes/profiles/obssistant/state.db` (read-only), Bot Chat session `local-b5ddf7cc…` (hidden, source `local`):

| Message id | Role | Starts with |
|---|---|---|
| 18 | assistant | `[PRIOR CONTEXT — for reference only; not a new message] … [END OF PRIOR CONTEXT — COMPACTI…` |
| 53 | user | `[CONTEXT COMPACTION — REFERENCE ONLY] Earlier turns were compacted into the summary below.` |
| 218 | user | `[CONTEXT COMPACTION — REFERENCE ONLY] Earlier turns were compacted into the summary below.` |

So the session has been compacted more than once, and each time the summary is stored as a normal message. Hermes stores two marker formats: a `[CONTEXT COMPACTION …]` user message, and an earlier `[PRIOR CONTEXT …]` assistant message.

## Where it comes from

- `.obsidian/plugins/realclaudian/src/providers/hermes/history/hermesHistoryReplay.ts:25` (`buildHermesHistoryMessages`). Every `user_message_chunk` in the replay becomes a user message (`:68`–`:79`), and the chunks after it become that turn's reply. Nothing marks or skips compaction messages.
- `.obsidian/plugins/realclaudian/src/providers/hermes/app/HermesProbe.ts`, `readHistory`, runs the `session/load` replay that feeds it.
- `.obsidian/plugins/realclaudian/src/providers/hermes/execution/HermesExecutionSession.ts:262` emits `context_compacted` after a `/compact` turn, but that only covers compactions the plugin starts, not automatic ones, and doesn't affect history.

Not checked: whether Hermes Desktop hides these messages (and how), whether the replay carries any flag that marks them, and whether the bug also shows up live, right after compaction, or only after the chat is reloaded.

## Fix (2026-12-14)

The `session/load` replay does mark these messages: Hermes tags each chunk's `_meta.hermes` with `compactionSummary` (a pure handoff) or `containsCompactionSummary` (real content, then the summary). `buildHermesHistoryMessages` now skips the first kind and keeps only the real content before the `[END OF PRIOR CONTEXT …]` delimiter of the second (`src/providers/hermes/history/hermesHistoryReplay.ts`, `readChunkText`). The reply after a summary still shows, as an assistant message without a user prompt above it. Test: `tests/unit/providers/hermes/hermesProvider.test.ts`, "hides compaction handoffs".

Checked against the live Bot Chat replay: the first chunk is the `[CONTEXT COMPACTION …]` user message with `compactionSummary: true`.

## Related

- [[Features to be adding]]
