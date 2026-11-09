# ponytail 5.3.3

Source: https://github.com/DietrichGebert/ponytail

Upstream commit: `96608e078b2d5ea607c5c3b8b5a54d1c1fba6846` (2026-10-29).

Copyright (c) 2026 DietrichGebert. MIT license, kept verbatim in `LICENSE`.

`SKILL.md` is `skills/ponytail/SKILL.md` from that commit, unmodified. It is
the canonical ruleset; Irgatos imports it as text and hands it to agents when
Ponytail mode is on (`src/features/ponytail/model/ponytailRules.ts`).

Irgatos adapts the upstream harness integrations rather than copying them:

- Irgatos injects the ruleset once per provider conversation, again when the
  rules or level change, and a one-line "Ponytail OFF" notice when it is turned
  off.
- `/ponytail [lite|full|ultra|off]` and the stop phrases "stop ponytail" and
  "ponytail modunu kapat" work in every Irgatos composer and are handled by the
  app, so they never reach the agent.
- The status bar chip toggles Ponytail mode alongside the ADHD switch.

To update, replace `SKILL.md` with the new upstream file and bump the version
and commit above. The rules version the app tracks is derived from the file's
contents, so open chats receive the new rules on their next turn.
