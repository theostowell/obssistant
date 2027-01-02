---
tags:
  - obssistant
  - roadmap
updated: 2026-12-24
---

# Features to be adding

Making Obssistant match the Hermes Desktop agent experience inside Obsidian. Each feature is taken from how Desktop does it in its own source (`apps/desktop/src/plugins/hermes-bots/`).

## Done

- [x] A bot is a Hermes profile rooted at the vault, created from the setup dialog (install Hermes, check it, create the profile with its soul).
- [x] The Bot Chat is Hermes' real one: the profile's hidden "Bot Chat" session, found by name on every open, so it's the same chat Desktop opens from the agent.
- [x] The agent's real Hermes sessions are listed under the bot, including ones started in Desktop.
- [x] **New** starts a throwaway sub-session and leaves the Bot Chat alone.
- [x] Archive, restore, pin, rename and delete in Obsidian change the same session in Hermes.
- [x] The Bot Chat can't be renamed, archived or deleted from Obsidian. Removing its view only removes the view.
- [x] Soul, memory and "about you" can be edited from the bot's menu and from Hermes settings.
- [x] **Changes made in Desktop show up in Obsidian.** Renames, pins, archives, restores, deletes and new sessions from any Hermes app appear in the vault within a few seconds, without opening the bot. Obsidian watches the profile's session store and never sends those changes back.
- [x] **Bot status and "needs attention".** Each bot shows a status dot, and "Needs attention" when Hermes isn't installed, the profile is missing, no model is set, the provider is signed out, or a turn failed on sign-in, quota or setup. The reason is in the tooltip. The bot's menu has "Check status" and, where it helps, "Set up model and sign-in in Terminal" (`hermes model`).
- [x] **A model picker for each bot.** "Model…" in the bot's menu sets the profile's model from the providers it's signed in to, through Hermes' own model switch. It is the default for new chats; a chat keeps the model picked in its own menu.
- [x] **Settings that talk about Hermes.** Four tabs: General, Bots, Hermes, Advanced. No other harnesses, no Skills tab, no settings Hermes ignores. Each bot has a settings page like Desktop's agent settings (model, personality, reasoning, memory, "learns about you", auto-compress, max steps, working folder, files, roster actions), saved in its Hermes profile. General has the approval mode for new chats; the Hermes tab has Update Hermes.
- [x] **Several bots.** New Bot on the Bots header; pin to top, hide or show (with "Show hidden Bots"), duplicate (copies the profile's config, soul and skills), and delete the bot with its Hermes profile. Each bot's chats run on its own profile, so opening one never restarts another's chats.
- [x] **Grok Bots.** Sign in under Settings → Grok Bots (in the browser, or with the Grok Bot app's sign-in on a Mac), and your Grok Bots are listed next to the Hermes ones, each with its real chat. Text only, and they can't open the vault. It uses the app's private connection, so an app update could break it.
- [x] **Hermes on a server only.** "Connect to a server" in New Bot uses the Hermes on your VPS over Tailscale, through the same gateway Desktop uses, with nothing installed on the Mac. Chats, history, approvals, questions, models, commands, live changes, and creating, duplicating and deleting bots all work there. A server bot can be the main one.

## Next up

The four items above are done. The next ones come from "Later".

## Later

- [ ] The new bot greets you when it's created ("tell me about yourself"), as Desktop does.
- [ ] A "This chat never resets" marker on the Bot Chat.
- [ ] Per-bot skills, toolsets, MCP servers and plugins (Desktop's "Advanced" tab).
- [ ] Create options: clone from another profile, start fresh, start empty, share keys with the main profile.
- [ ] An avatar for each bot.
- [ ] Notifications for new activity ("New message for …").
- [ ] Scheduled jobs (cron) for each bot.
- [ ] Group chats, with bots messaging each other.
- [ ] Search and filters across bots and group chats.

## Housekeeping

- [ ] Test the Bot Chat, session syncing, status, model picker, several bots and the new settings live in Obsidian. All of it is covered by automated tests, but none of it has been tried in the app yet.
- [ ] Try a real chat with a VPS bot in Obsidian. Then move the local `obssistant` bot to the VPS, set the default profile to a VPS bot, and only then uninstall Hermes from the Mac.
- [x] A chat's model menu lists the main (connected) profile's models. For a second bot whose profile uses other providers, set its model from the bot's "Model…" dialog. (Fixed: each bot's in-chat model selector now discovers and switches its own profile's models.)
- [x] Fix [[Bugs/Title generation leaves a visible session]]: every new chat's title request is saved as its own visible Hermes session.
- [x] Fix [[Bugs/Compaction summary shows at the top of the Bot Chat]]: Hermes' compaction summary and the reply to it show in the chat as a real exchange.
- [x] Fix [[Bugs/Messages from desktop don't auto stream]]: a turn taken in Hermes Desktop didn't show in the open chat.
- [x] Fix [[Bugs/Desktop sessions fail with Internal error (invalid_params)]]: a chat started in Hermes Desktop couldn't be continued in Obsidian.
- [x] Fix [[Bugs/New chats under a bot show Model unavailable]]: a new chat under a bot started on Claude instead of the bot, with no models to pick.
- [x] Fix [[Bugs/Chats fail with gateway refused the ticket after Hermes updates]]: once the server's Hermes restarted, every message failed until Obsidian was restarted.
- [x] Fix [[Bugs/Chats stop working ten minutes after Obsidian connects]]: new chats failed once Hermes' ticket process had been idle for 10 minutes.
- [x] Fix [[Bugs/Bots can't find notes attached from the vault]]: linked and mentioned notes reached the bot as vault paths, not full ones.
- [ ] Decide what to do with the old bot in `.trash/obssistant-legacy-bot/`.
- [ ] Commit the work. Everything is still uncommitted on `theostowell/claudian-fork-worktree-setup`.
