---
tags:
  - obssistant
  - bug
status: fixed
found: 2026-12-29
---

# New chats under a bot show Model unavailable

A new chat under a bot shows "Model unavailable" with Claude's icon, and its model menu says "No models available", while the bot's own Bot Chat lists its models normally.

## Repro

1. Connect a profile that has no known models (here `default` on this Mac), and use bots that live on a server.
2. Leave Claude enabled, with no Claude models selected.
3. Open a bot whose Bot Chat has a working model, and press **New**.

## Evidence

- The vault's Hermes settings had 84 models cached for the server bot and none for the connected profile `default`.
- Two chats under bots were saved with `providerId: claude`, `selectedModel: haiku`. They were bound to Claude, not to the bot.

## Where it comes from

- `src/features/chat/tabs/TabIdentity.ts:41` → `createTabIdentity` picks a blank chat's provider before its bot is known. With no model on the connected profile, it falls back to Claude.
- `src/features/chat/tabs/TabManager.ts:65` → `applyDraftSeed` then attaches the bot, but nothing picked the provider again.
- `src/features/chat/ClaudianView.ts` → `landInBotChat`: while the panel opened the Bot Chat (seconds, for a bot on a server), it showed a blank chat with no bot, also on Claude. Deleting the shown chat left the same kind of blank chat.
- The model lookup added in 1.1.1 asks the chat's provider for models, so on Claude it never asked Hermes.

## Fix (2026-12-29)

- `resolveBlankTabReselection` (`TabIdentity.ts`) always puts a bot's blank chat on the bot's own provider, with the bot's default model. It runs when the chat's bot is set or changed, and on every model list refresh.
- The model menu of a bot's blank chat lists only that bot's models.
- With Sessions off, a blank chat with no bot joins the vault's main bot (`adoptBlankDraft`, `ClaudianView.ts`). The Bot Chat still replaces it once it opens.
- Until a bot's models are known, the button says "Set up models" and no other provider's model is saved with the chat.

Tests: `TabManager.dom.test.ts`, "a new chat under a profile Bot"; `ClaudianView.test.ts`, "a blank chat nobody started under a Bot".

Not done: the two chats already saved on Claude stay on Claude, since a started chat can't change provider. Start new ones instead.

## Related

- [[Features to be adding]]
