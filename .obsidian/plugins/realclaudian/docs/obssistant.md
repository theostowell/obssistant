# Obssistant: what we are building

Obssistant is Hermes inside Obsidian. Someone who installs it gets a Hermes agent they use from their vault, with Obsidian as the interface. It is a fork of Claudian, but Claudian supplies only the UI and packaging. The product follows Hermes.

## The shape

- **Hermes is the backend.** The plugin talks to Hermes over ACP (`hermes [-p <profile>] acp`). Hermes owns the persona (SOUL), model, memory, skills and sessions. The plugin sends no system prompt of its own.
- **Bot Chat.** Every install has one permanent Bot Chat: the main, long-running conversation with the bot. It cannot be deleted. `/new` compacts it; it never forks or replaces it. A Bot Chat is identified by its bot, not by a stored session pointer.
- **No hidden agents.** Every Hermes profile the plugin can reach, on this machine or on a remote box, gets a bot automatically, taking its name, description, pin and hidden flag from Hermes. Only a profile hidden in Hermes, or hidden here, is hidden.
- **More bots are optional.** One bot is the default. Users who want more can add them (New Bot on the Bots header, or Duplicate), and each gets its own permanent Bot Chat. Each bot is its own Hermes profile, and its chats run on that profile. As in Hermes Desktop, a bot can be pinned to the top, hidden from the list (it keeps working), or deleted with its profile. Its Bot Chat is permanent only while the bot exists.
- **Sessions.** Besides the Bot Chat there are ordinary sessions: separate chats the user can create, reopen and delete. Each is a Hermes session; any ACP process can reattach to it, and history is rebuilt by replaying `session/load`.
- **Grok Bots are an optional guest.** Once the user signs in from the welcome's "Use my Grok Bots" or under Settings → Grok Bots (in the browser, or on a Mac with the Grok Bot app's sign-in), their bots from Grok Bot are listed next to the Hermes ones, each with only its one chat. They live in xAI's cloud: they can't open the vault, they are managed in their app, and Hermes stays the default. The connection uses the app's private backend, so an app update can break it. See `src/providers/grokbot/AGENTS.md`.
- **Nothing else.** The surface is the Bot Chat(s) and sessions. Anything from Claudian that doesn't serve those goes.

## Install

Hermes can run here or only on a server the user reaches over SSH or Tailscale. The server is the main case, so the bot setup asks for it first: the SSH address and the vault's folder there, then Connect. Nothing is picked for the user: a Hermes found on this computer adds no bots until they choose it. Choosing a machine brings in every bot on it, and Settings → Hermes → Where your bots run connects or disconnects machines later. A server's bot is the vault's main one unless the user pins another. Nothing is installed on this machine except, if it has none, an SSH key; chats use the server's gateway as Hermes Desktop does. When a server doesn't connect, one command in a terminal (`hermesServerSetup.ts`) gets it ready: key sign-in, the lean Hermes, a model, the folder, and the gateway as a service. It can be run again safely. The folder is the server's own copy of the vault; keeping it in sync is the user's choice of Obsidian Headless, Git or Syncthing. The rest of this section is about running it here.

Obssistant needs only a minimal Hermes: the agent core plus its ACP server. It does not need Hermes Desktop, the TUI, the web UI, a browser, voice or messaging platforms. Setup docs should recommend this install and say the extras are not needed.

Measured on macOS (2026-12-09): core + `acp` is about 128 MB of Python packages and passes `hermes acp --check`. A fresh install with the installer's `--skip-browser` and no Desktop is about 1 GB; the default installer, which also builds the TUI and web UI, is about 3 GB.

## Data

The plugin's id is `obssistant` and everything it stores (settings, session records, projects, bots) lives in the hidden vault folder `.obssistant/`, so it can be installed next to Claudian, whose `.claudian/` it never touches. The source folder keeps the name `realclaudian`: `git subtree` pulls upstream by that path. Bots are local to one vault on purpose. The vault root is the agent's working folder.

## Settings

Five tabs, about Hermes and the bots only. **General**: language, Sessions, approval mode for new chats, titles, auto-archive (only with Sessions on), notes never attached, display and send key. **Bots**: each bot's page, like Hermes Desktop's agent settings: status, model, personality, reasoning, memory, "learns about you", auto-compress, max steps, working folder, files, and pin/hide/duplicate/delete. These are written to the bot's Hermes profile. A Grok Bot's page has only status and pin/hide/edit. **Hermes**: installation, Check, Install and Update. **Grok Bots**: sign in, check and sign out. **Advanced**: default profile, Hermes environment, reply rendering, media folder, navigation keys and plugin API. Claudian's Providers and Skills tabs, custom system prompt and user name stay in code behind `OBSSISTANT_SETTINGS_LAYOUT` (`src/core/obssistant/policy.ts`).

## Look

A bot's mark is its Hermes profile's own picture (`assets/avatar.*`, copied into `.obssistant/bots/<profile>/avatar.png`). A profile without one gets its provider's Bot icon (`getBotIcon`): Hermes Agent's app icon on its white tile, or Grok Bot's ball face cut out in the text colour, so it follows the theme. The composer's model button shows no icon for Hermes. The plain Obssistant rounded square (purple radial gradient lit from the top left, no face) is only for the welcome page without a Bot, and for Bots that aren't profiles. Brand purple is `#8758ff`. Everything else coloured in the chat (the message box, "Thinking…", the user's message bubbles, the context gauge) takes the vault's accent colour (Settings → Appearance). Keep Claudian's conversation navigator, since the product leads people to one long Bot Chat.

## Later

Bot-to-bot messages, scheduled routines and group chats, as in Hermes Bot Mode.
