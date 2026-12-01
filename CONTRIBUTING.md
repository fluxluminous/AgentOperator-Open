# Contributing

Thanks for helping. A few things keep the project easy to work on:

- **Small pull requests.** One logical change each, with a short description of why.
- **Tests.** Add or update tests next to the code you change (`fleet/tests`,
  `voice/bridge/tests`, `voice/web/tests`). See `CLAUDE.md` for how to run them.
- **No personal data.** No real names, emails, machine or network names, Apple team or
  bundle ids, device ids or home folders in code, tests or docs. Use neutral examples.
  `python3 scripts/scan-personal.py --words <your-word-list>` checks a tree.
- **No dialogs.** Code must never pop a password, Keychain or permission prompt; prefer
  modes that fail and report.
- **Stay close to Claude Code.** If Claude Code can already do something, use it rather
  than re-implementing it.

Bugs and feature ideas are welcome as issues. Please include your macOS version, Claude
Code version, and what you expected to happen.

By contributing you agree that your contribution is licensed under this project's licence,
the PolyForm Noncommercial License 1.0.0 (see LICENSE).
