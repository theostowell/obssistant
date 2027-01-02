---
tags:
  - obssistant
  - bug
status: fixed
found: 2026-12-31
---

# Chats fail with gateway refused the ticket after Hermes updates

Every message to a bot on a server fails with "Error: gateway refused the ticket: invalid_control_response" until Obsidian is restarted.

## Repro

1. Open a chat with a bot that lives on a server.
2. Restart Hermes' gateway on the server. Its daily update does this.
3. Send a message in Obsidian.

## Evidence

- Obsidian's connection to the server (`gateway tickets --serve`) started at 04:59 on 31 December. The gateway restarted at 06:04, in the daily update. The message at 11:01 failed.
- A new `hermes gateway attach` on the server worked at the same moment, so Hermes itself was fine.

## Where it comes from

- `gateway tickets --serve` looks up the gateway once, when it starts. After a restart it still asks for the old one, and Hermes refuses every ticket.
- `src/providers/hermes/gateway/HermesGatewayLink.ts` → `leaseHermesGatewayLink` shares one connection per server and only replaced it when its `ssh` process ended. A gateway restart doesn't end it.
- The connection should close 2 minutes after its last use, but `watchHermesGatewaySessions.ts` retries every 30 seconds on the same one, so it never did.

## Fix (2026-12-31)

- When a ticket is refused, `HermesGatewayClient.open` drops that connection and tries once on a new one. Nothing has been sent at that point, so no message can go twice.
- The old connection closes once nothing uses it.

Tests: `HermesGatewayClient.test.ts`, "opens a new link when a restarted gateway refuses the old one".

## Related

- [[Features to be adding]]
