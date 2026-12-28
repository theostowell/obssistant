# Obssistant

Your Hermes bots, inside Obsidian. Each bot has one ongoing chat that never resets, and runs on your own server or on your computer. You can also chat with your Grok Bots (experimental: it relies on the Grok Bot app's private connection, so an app update can break it).

Obssistant is a fork of [Claudian](https://github.com/YishenTu/claudian) (MIT, by Yishen Tu). It has its own id and storage, so it can be installed next to Claudian. Turn on only one of the two in a vault, since they share style names.

## Install

You need the Obsidian desktop app (1.13 or later) on macOS or Linux, and a server or computer with [Hermes](https://hermes-agent.nousresearch.com/docs/getting-started/quickstart), or a Grok Bot account. Windows is untested.

1. Download `obssistant.zip` from the [latest release](https://github.com/theostowell/obssistant/releases/latest) and unzip it.
2. Copy the `obssistant` folder into your vault's `.obsidian/plugins/` folder. The `.obsidian` folder is hidden: on a Mac, press Cmd+Shift+. in Finder to see it.
3. Restart Obsidian, then turn on Obssistant under Settings → Community plugins.

To get updates automatically, install the [BRAT](https://github.com/TfTHacker/obsidian42-brat) plugin instead and add `theostowell/obssistant` to it.

## Connect your bot

- **Hermes on a server:** choose "Connect to my server" on the welcome screen (or later under Settings → Obssistant → Hermes), enter the address you use for SSH and the folder on the server that holds your vault, then choose Connect. Every bot on the server joins your vault.
- **Hermes on this computer:** choose "Use Hermes on this computer". Obssistant never adds these bots unless you do.
- **Grok Bots:** choose "Use my Grok Bots" on the welcome screen, or sign in under Settings → Obssistant → Grok Bots.

A bot on a server works in the server's own copy of your vault. Keep that folder in sync yourself, for example with Obsidian Sync (Obsidian Headless), Git or Syncthing.

## This repository

The repository is also the Obssistant development vault: the plugin is built and documented here, and installed in it.

### Layout

- The repository root is the vault: `Welcome.md`, the roadmap (`Features to be adding.md`), `Bugs/`, `Projects/`, and `.obsidian/`.
- `.obsidian/plugins/realclaudian/` holds the plugin's full source. The plugin's id is `obssistant`; the folder keeps upstream's name because `git subtree` finds it by path. It is also the folder Obsidian loads the plugin from, so a build there updates the installed plugin directly.
- Obsidian skips dot-folders, so the plugin's `node_modules/` is never indexed as vault content.

### Develop

```bash
cd .obsidian/plugins/realclaudian
npm install
npm run build   # or: npm run dev   (watch mode)
```

Then reload the plugin in Obsidian: toggle it under Settings → Community plugins, or run "Reload app without saving".

Leave `OBSIDIAN_VAULT` unset in `.obsidian/plugins/realclaudian/.env.local`. The build already writes into this vault, and setting it would also copy the build into another vault.

### Upstream

Claudian is vendored as a squashed `git subtree` from the `claudian-upstream` remote. To pull in upstream changes:

```bash
git remote add claudian-upstream https://github.com/YishenTu/claudian.git  # once per clone
git subtree pull --prefix=.obsidian/plugins/realclaudian claudian-upstream main --squash
```

The pre-fork Obssistant plugin (0.2.0) is in the git history.

### Release

The version in `package.json` and `manifest.json` must match the release's tag. Attach `main.js`, `manifest.json` and `styles.css` (BRAT reads these) and `obssistant.zip` (the same files in an `obssistant` folder, with the licence).

## License

MIT. See [LICENSE](LICENSE). Obssistant is based on Claudian, copyright Yishen Tu.
