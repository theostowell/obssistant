---
tags:
  - obssistant
  - bug
status: fixed
found: 2027-01-02
---

# Chats stop working ten minutes after Obsidian connects

Opening a chat with a bot on a server, or sending its first message, fails about 15 seconds later with "The Hermes gateway did not answer in time." It keeps failing until Obsidian is restarted. A chat that was already connected carries on.

## Repro

1. Open Obsidian with a bot that lives on a server running Hermes from 30 December 2026 or later.
2. Open no new chats for 10 minutes.
3. Open a chat that isn't connected yet and send a message.

## Evidence

- On 2 January the Personal vault (1.1.2) connected at 07:18:09. The server logged the end of its `gateway tickets --serve` at 07:28:10. At 12:16 the Mac's `ssh` was still running, with Obsidian's session watch still connected through it.
- Hermes' `hermes_cli/gateway_runtime_tickets.py` has `IDLE_EXIT_SECONDS = 10 * 60`, added on 30 December (`c07ef7db58d`).

## Where it comes from

- `ssh` doesn't exit when its command ends while a connection is still open through it, and `watchHermesGatewaySessions.ts` always keeps one open.
- `src/providers/hermes/gateway/HermesGatewayLink.ts` → `isAlive` only looked at the `ssh` process, so every new chat asked a process that was gone.

## Fix (2027-01-02)

- The link counts as ended once the ticket process closes its output. The next chat opens a new one, and the old `ssh` closes after its last user.
- The retry from [[Bugs/Chats fail with gateway refused the ticket after Hermes updates]] covers whatever this misses.

Tests: `HermesGatewayLink.test.ts`, "opens a new link once an idle one stops giving tickets, though its ssh is still up".

## Related

- [[Features to be adding]]
