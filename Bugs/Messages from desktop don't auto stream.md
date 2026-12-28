---
tags:
  - obssistant
  - bug
status: fixed
found: 2026-12-14
---

If I message the bot from the Hermes desktop app, it doesn't automatically stream into the sidebar view of things inside of the Obssistant.

## Fix (2026-12-14)

The profile watcher (`BotSessionWatch`) already noticed Desktop's writes to `state.db`, but only to sync the session list. And Hermes reported no history revision, so the open chat never knew its transcript had changed.

- The bridge's `read-sessions` now returns each session's `revision` (`message_count:transcript_revision`), and `HermesConversationHistoryService.readNativeHistoryRevision` reads it (`src/providers/hermes/history/HermesConversationHistoryService.ts`).
- After each sync, `BotSessionWatch` asks the session pool to revalidate the Bot's open chats, the Bot Chat included. A chat whose revision changed is reloaded in place; an unchanged one is left alone (`src/features/chat/bots/BotSessionWatch.ts`).

It isn't token-by-token streaming: the watch settles for 1.5 s and fires at most every 5 s, so a Desktop turn shows up in steps, and the chat refreshes once the turn is saved. A chat that's busy with its own turn isn't reloaded until it's idle.

## Related

- [[Features to be adding]]
