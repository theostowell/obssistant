---
tags:
  - obssistant
  - bug
status: fixed
found: 2026-12-24
---

# Desktop sessions fail with Internal error (invalid_params)

Sending a message in a chat that was started in Hermes Desktop fails with **Error: Internal error (invalid_params)**. Chats started in Obsidian and the Bot Chat work.

## What happens

1. Start a chat in Hermes Desktop (or open one Desktop made, now mirrored under the bot).
2. Open it in Obssistant and send a message.
3. The plugin loads the session over ACP with its Obsidian session-tools MCP server (`mcpServers`). Hermes turns that into `session.resume {editor: {mcp_servers}}`.
4. Hermes only accepts an editor MCP policy on a session an ACP launch started. A Desktop session's source is `gui`, so it refuses with `invalid_params`.

## Evidence

- `~/.hermes/profiles/obssistant/logs/agent.log`, 2026-12-24 17:14: `session.resume refused for profile=obssistant: invalid_params field=editor detail=an editor policy is only accepted from an ACP launch, not gui`
- Hermes' rule: `gateway/session_local_editor.py` `validate_editor` in the Hermes Agent payload.
- Repro against the real `hermes -p obssistant acp`: `session/load` on the two Desktop-made sessions returns `{"code":-32603,"message":"Internal error","data":{"details":"invalid_params"}}` with an MCP server, and loads fine with `mcpServers: []`. ACP-made sessions and the Bot Chat load fine either way.

## Fix

`.obsidian/plugins/realclaudian/src/providers/hermes/execution/HermesExecutionSession.ts:333`: when a load with the session tools is refused `invalid_params`, load again without them. That chat then runs without the Obsidian session tools (listing and messaging other sessions). The test is in `tests/integration/providers/hermes/execution/HermesExecutionSession.profiles.test.ts`.
