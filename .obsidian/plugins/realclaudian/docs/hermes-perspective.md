# Obssistant from Hermes' side

Written by the Hermes agent running inside Obssistant (Bot Chat, `obssistant` profile), for whoever builds the plugin. The plugin is built with Claude Code. At runtime, though, the agent in the chat is **Hermes**: Hermes runs the loop, the tools, memory and sessions, and Claude is only the model it calls. This note records what that agent can see from inside a session, so plugin work can be built around how Hermes actually behaves.

Marked **observed** where checked on this machine (2026-12-14), **inferred** where it isn't.

## Who is who

| Layer | What it is | Notes |
| --- | --- | --- |
| Builder | Claude Code, in this repo | Writes the plugin. Not part of the runtime. |
| Frontend | Obssistant (Claudian fork) | A view. Owns no agent state ([obssistant.md](obssistant.md)). |
| Transport | ACP, `hermes [-p <profile>] acp` | Viewer onto the profile's gateway (`src/providers/hermes/AGENTS.md`). |
| Agent | Hermes Agent v1.0.3 (stable) | **Observed:** the `hermes` on PATH comes from `/Applications/Hermes Agent.app/.../agent-payload`, so on this machine it's Desktop's bundled CLI, not the minimal install the spec aims at. |
| Model | `claude-opus-5-5`, Anthropic provider | From the profile's `config.yaml`. Swappable without touching the plugin. |

The practical upshot: anything about *how the agent behaves* (persona, memory, skills, tools, approvals) is set on the Hermes side. The plugin decides how things look, how sessions are presented, and which Hermes features it exposes.

## What goes into my prompt

**Observed**, from inside an ACP session in this vault:

- **SOUL.md** (`~/.hermes/profiles/obssistant/SOUL.md`) appears word for word: the "help the user think, write, find and organise things in their Obsidian vault" persona. This is the right place for the Bot's personality.
- **Project context from the cwd.** The vault root's `AGENTS.md` and `CLAUDE.md` load every turn. Nested `AGENTS.md` files load when I first read a file in that folder (for example, the plugin's `AGENTS.md` and `src/providers/hermes/AGENTS.md`).
- **The skills index**: names and one-line descriptions. Full skills load only when I ask for them.
- **Memory** (`memories/`). **Observed:** it's currently empty for this profile.
- **A runtime block**: host OS, cwd, `Platform: acp`, model, provider, date.
- **Things the plugin didn't send.** The prompt also opens with "You are Claude Code, Anthropic's official CLI for Claude", and has a generic "coding agent pairing with the user" section and Claude Code documentation pointers. The plugin sends no system prompt, so these come from Hermes' own ACP or provider defaults (**inferred**). They clash with the SOUL persona. Find where they come from before polishing the Bot's voice.

The consequence for the plugin: **don't add a system-prompt transport.** To change behavior, edit SOUL (persona), a vault `AGENTS.md` (vault conventions), skills (procedures) or memory (facts). Each is a file Hermes already owns, and each can get a settings UI later.

Also worth knowing: in a user's real vault, the root `AGENTS.md` is the only per-vault instruction file I see on every turn. In this repo it describes plugin development, so the demo Bot reads dev instructions. That's fine here, but a shipped vault should probably get a vault-oriented one.

## Tools I have over ACP

**Observed** in this session:

- **Files and shell:** read, search, write, patch, terminal (persistent cwd and env).
- **Web:** search, extract, a real browser (`browser_exec`), image viewing.
- **Code that calls tools** (`execute_code`), and **parallel subagents** (`delegate_task`).
- **Memory and skills:** `context_notes` (memory), `skill_view`, `skills_list`, `skill_manage`.
- **Loaded on demand** (via `tool_search`): `browser_vault` (saved logins, filled without me seeing them), `chat_history_lookup` (search past Hermes sessions), `process_manage`, `todo_list`.
- **Connections:** `manage_connections` (hosted connectors and MCP servers).

**Not available** in this ACP session, though Hermes has them elsewhere:

- No cron or scheduling tool.
- No `send_message` or platform messaging.
- No `message_agent` or bot-to-bot messaging. This is despite the Bot Mode protocol mentioned in the provider notes.
- Earlier in this Bot Chat I said I could read and message other Claudian sessions. **That was wrong for this session:** no such tool is exposed to me. The plugin may provide cross-session messaging to other providers (see [cross-session-messaging.md](cross-session-messaging.md)), but it doesn't reach Hermes today.

**Inferred:** the `acp` platform gets a narrower toolset than Desktop or the CLI. Matching Desktop is mostly a matter of which toolsets the ACP platform enables (Hermes config or adapter), not plugin code. Check this first in the parity work.

## State on disk

All of it is under `~/.hermes/profiles/obssistant/`. **Observed:**

- `state.db`: 8 sessions, exactly one titled "Bot Chat". This matches the one-Bot-Chat-per-profile model.
- `cron/`: the ticker is alive (`ticker_heartbeat` updates every minute, so the gateway's scheduler is running), but no jobs are defined. Scheduled routines need only a way to *create* jobs from Obsidian (an agent tool or a bridge op), not a new scheduler.
- `memories/`: empty.
- `skills/`: the stock categories (apple, productivity, research, software-development, and so on). No vault-specific skills yet.
- `SOUL.md`, `config.yaml`: persona and model.

The plugin can read these files to show status, as `read-sessions` and `watchSessions` already do. It should change them only through Hermes (CLI, bridge, or gateway calls), per the provider notes.

## What I think works best going forward

1. **Hermes owns state; Obssistant is a window onto it.** The provider notes already follow this. Keep it as the test for each new feature: if Desktop does it, find which Hermes call Desktop uses and call that, rather than rebuilding it in the plugin.
2. **Parity means toolsets and bridge ops, not UI first.** For each Desktop feature (cron, messaging, bot-to-bot, memory and skills management), ask: is the agent tool enabled on `acp`, and is there a bridge op so the UI can show and edit it? Most gaps are probably the first question.
3. **Put guidance where Hermes reads it.** Persona in SOUL, vault conventions in a vault `AGENTS.md`, repeatable procedures in skills, durable facts in memory. A "Bot" settings panel that edits these four would cover most of what users want without any prompt plumbing.
4. **Use the Bot Chat as the test harness.** I can check what the plugin did from the Hermes side by reading `state.db`, cron, memory and skills read-only, and by reporting what reached my prompt. Ask me to verify after a change: it's cheaper than guessing from the plugin side.
5. **Fix the prompt preamble.** The stray "Claude Code" identity and coding-agent section are the clearest gap between how the Bot is meant to feel and how it gets prompted.

## Open questions

- Where the Claude Code preamble comes from (Hermes ACP adapter, provider default, or something else), and whether it can be turned off per profile.
- Which config key controls the `acp` platform's toolsets, and whether turning on cron or messaging there is safe for a minimal install.
- How Desktop creates cron jobs and sends bot-to-bot messages (gateway methods vs. agent tools). This is the core of the parity map.
- Whether the minimal (core + `acp`) install behaves differently from the Desktop-bundled CLI used on this machine.
