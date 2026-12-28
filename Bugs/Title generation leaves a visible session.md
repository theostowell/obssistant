---
tags:
  - obssistant
  - bug
status: fixed
found: 2026-12-14
---

# Title generation leaves a visible session

Each new chat's title is generated in its own Hermes session. That session is saved to the profile, isn't hidden, and shows up as a chat of its own, both in the bot's session list in Obsidian and in Desktop.

## What happens

1. Start a chat with a bot (for example with **New**) and send the first message.
2. The plugin asks Hermes for a title in a separate auxiliary session.
3. Hermes saves that session to the profile's `state.db` as a normal session (`source = local`, `hidden = 0`), titled after the chat.
4. That session then appears in the bot's session list next to the real chat.

## Evidence

From `~/.hermes/profiles/obssistant/state.db`, for the chat "Review features to be adding" on 2026-12-14:

| Session | Title | Source | Hidden | Messages |
|---|---|---|---|---|
| `local-1ce1186f…` | Review features to be adding | acp | 0 | the real chat |
| `local-97099173…` | Identify chat that isn't bot | local | 0 | 2 |

Both started at 12:42:43. The second session's only messages are the title prompt ("You are a specialist in summarizing user intent… Generate a concise, descriptive title") and the model's reply. Older chats look like they follow the same pattern ("Review shared Welcome.md chat", "New chat with Welcome.md").

There are also two empty ACP sessions (`local-ede9246b…`, `local-e39f25eb…`, 0 messages, 2026-12-12). They may be a related leak, but that hasn't been confirmed.

## Where it comes from

- `src/core/providers/ProviderRegistry.ts` → `createTitleGenerationService` builds a `TitleGenerationService` on the auxiliary execution context.
- `src/core/auxiliary/TitleGenerationService.ts` runs it through `AuxiliarySessionController` (`startRoot` → `execute` → `dispose`). On Hermes, that opens a real ACP session (`src/providers/hermes/execution/HermesExecutionSession.ts`), and Hermes persists it.
- `src/providers/hermes/runtime/hermesGatewayBridge.ts` → `_read_sessions` lists the profile's sessions but leaves out only the Bot Chat (by title), hidden rows and `_DENIED_SOURCES`. The title session is none of those, so it gets listed.

Inline Edit uses the same auxiliary path (see the comment at `HermesExecutionSession.ts:619`), so it probably leaks sessions the same way.

## Possible fixes

- Have Hermes treat auxiliary sessions as ephemeral: mark them hidden, or give them an internal source that's in `_DENIED_SOURCES`, at creation.
- Delete the auxiliary session after `dispose()`.
- Generate the title without a session at all, if Hermes has a one-shot call for it.

The first fix also keeps them out of Desktop, which the plugin can't filter.

## Fix (2026-12-14)

Hermes can't tell these sessions apart: every ACP session gets `source = local` after its first turn, real chats included, and ACP has no "hidden" flag. So the plugin deletes the session itself. An `ephemeral` Hermes execution session (title generation and Inline Edit both use that lifecycle) deletes the session it created when it's disposed, using the same gateway `session.mutate delete` as deleting a chat (`src/providers/hermes/execution/HermesExecutionSession.ts`, `dispose`; wired in `registration.ts`). Test: `HermesExecutionSession.profiles.test.ts`, "deletes the session an auxiliary request made".

Not done: the title sessions already in the profile (for example `local-97099173…`, `local-6bac8d37…`) are still there. Delete them from Desktop or the vault if you want them gone. The empty 0-message ACP sessions are a separate thing; the plugin doesn't list them.

## Related

- [[Features to be adding]]
