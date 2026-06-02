# Contributing to Obssistant

Thanks for helping shape Obssistant.

## Development principles

- Keep the plugin local-first and transparent.
- Do not add telemetry.
- Make network behavior explicit and user-controlled.
- Prefer provider-neutral interfaces.
- Keep agent actions reversible or gated by clear user approval.

## Local setup

```bash
npm install
npm run dev
```

Use a dedicated test vault for development.

## Pull requests

Please include:

- A concise description of the change.
- Any manual testing notes.
- Screenshots for interface changes.
- Privacy or security implications, if any.

## Code style

Use TypeScript, keep functions small, and follow existing Obsidian API patterns where possible.
