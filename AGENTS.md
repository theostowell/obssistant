# AGENTS

This folder is an Obsidian vault, and it's your working folder. Read this file to learn how the vault is organised. Then open notes as you need them rather than assuming what's in them.

## What this vault is

The Obssistant vault: the development vault for the Obssistant plugin (Hermes inside Obsidian). The plugin is built here, and its roadmap, bugs and design notes live here as notes. It's also installed here, so it can be tried against real notes. Start at [[Welcome]].

## Layout

- `Welcome.md`: the vault's front page.
- [[Features to be adding]]: the plugin roadmap.
- `Bugs/`: one note per plugin bug.
- `Projects/`: one note or folder per project (e.g. [[Projects/Garden]]).
- Hidden folders (`.obsidian/`, `.obssistant/`, `.claudian/`, `.trash/`, `.context/`, `.agents/`, `.claude/`) are app and tool data, not notes. Leave them alone unless the task is about them.

## Conventions

- Notes are Markdown. Link notes with `[[wikilinks]]`, without the `.md`.
- Put a new project under `Projects/`. Put anything else at the root unless the user says otherwise.
- Document each plugin bug as its own note in `Bugs/`, titled with what goes wrong. Include `status` in the frontmatter, plus repro steps, evidence and the code involved (`path:line`). Link the note from [[Features to be adding]].
- Keep the user's voice. Suggest changes to their writing rather than rewriting it.

## Rules

- Search and read notes before saying what they contain.
- Small, clearly requested edits are fine. Ask before moving, deleting or rewriting many notes.
- When the user sets a new convention for how the vault is handled, record it here.
- The user's Personal vault runs only the version released on GitHub, installed and updated by BRAT, as users get it. Never copy a build into it or point `OBSIDIAN_VAULT` at it. To let the user try unreleased work, put the build in the demo vault, `~/obssistant-demo-vault`.

## Plugin source

This repo is also the source of the Obssistant plugin (a fork of Claudian), in `.obsidian/plugins/realclaudian/`. Before working on it, read `docs/obssistant.md` and the `AGENTS.md` files there. Run plugin commands from that folder. `npm run build` (or `npm run dev` to watch) writes `main.js` and `styles.css` into it, which installs the plugin in this vault. Reload the plugin in Obsidian to pick up changes. Upstream Claudian is a squashed `git subtree`; see `README.md` for pulling upstream.
