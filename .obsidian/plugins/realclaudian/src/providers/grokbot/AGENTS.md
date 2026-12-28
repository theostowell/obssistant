# Grok Bot provider

The bots of xAI's Grok Bot app, as chat-only Bots. Not to be confused with `grok`, Claudian's Grok Build CLI.

- It talks straight to the app's own private backend (`GrokBotClient`), as the app does. No public API exists. Released `gbot` (0.12.5, MIT, the source of the app sign-in decoding) rejects Grok Bot 1.14's gateway, so it isn't used. An app update can break this; check here first.
- Two sign-ins (Settings → Grok Bots). `GrokBotAccount` is Obssistant's own: the user signs in on the app's web page, and the session is kept in Obsidian's secret storage and renewed here. `GrokBotLoginReader` borrows the Mac app's: it decodes the saved token with the app's Keychain key and never renews it. The first wins, and never falls back to the second when it runs out, as that may be another account.
- Never print or log a token, the Keychain password or the derived key. Only Obssistant's own session is stored, only in secret storage, and tokens go only to `api2.cursor.sh`.
- `GrokBotClient.#call` is the one gate for signing out: while signed out, nothing reads the Keychain or reaches the server. The registration's `isEnabled` stays false, which keeps the provider out of model pickers, titles and inline edits.
- A message is sent once and never retried. A definite refusal gives the text back to the composer; an unknown outcome tells the user to check the chat.
- The backend has no "reply finished" signal, so a turn ends after a quiet spell. Later replies arrive through the session watch, as do messages from other devices.
- A conversation's `sessionId` is the bot's agent id. The transcript belongs to the app; private bot-to-bot messages in it are left out.
- Tests use the `GrokBotBackend` fake. Never send to a real bot from a test or a script without the user's word: it is a real message.
