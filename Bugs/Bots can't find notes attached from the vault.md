---
tags:
  - obssistant
  - bug
status: fixed
found: 2027-01-02
---

# Bots can't find notes attached from the vault

A linked note, a selection or a mentioned note reached the bot as a path inside the vault, such as `Try this.md`. A bot whose session isn't rooted at that folder can't find it.

## Repro

1. Open a new vault and connect it to a bot on a server.
2. Link a note to the chat and ask the bot about it.

## Evidence

- In the demo vault the bot got `path="Try this.md"` and said it had nothing to resolve it against: its folder was `/root/obs-personal`.
- That vault was also connected to the wrong folder. Its server line names `/root/obs-personal`, the server's copy of the Personal vault, so the demo notes aren't on the server at all. Full paths make that visible; they can't make the file exist.

## Where it comes from

- `src/providers/hermes/execution/HermesExecutionSession.ts` → `buildPromptBlocks` sent the vault's own paths unchanged.
- Inline Edit told a server's bot that the vault was at its path on this computer.

## Fix (2027-01-02)

- Linked content, selections and notes mentioned with `@` are sent with their full path on the bot's machine: this vault, or the server's folder (`appendFullPathContext`). The chat still shows the short links.
- Inline Edit gives the server's folder (`resolveExecutionWorkingDirectory` in `src/providers/hermes/registration.ts`).

Tests: `HermesExecutionSession.gateway.test.ts`.

## Related

- [[Features to be adding]]
