# Разработка самого ai-setup

These instructions are for contributors to this repository. They are not installed into user projects. User onboarding starts in README.md; the portable setup guide is skills/ai-setup/SKILL.md.

## Work

- Read the task index in `docs/development/BACKLOG.md` and the selected card in `docs/development/tasks/`, configured by this repository's `.ai-setup/project.json`. Users describe requests in chat; maintain the card and choose the work profile yourself. Agree a missing approach, then implement and check the agreed task autonomously.
- Keep one main task per project. Delegate bounded independent work; avoid competing edits to the same files.
- Preserve each project's existing rules and backlog organization. Reuse a compatible task source; otherwise attach a small managed index with separate task cards beside it. Do not impose the template or migrate an existing backlog automatically.
- Research only a consequential unknown. Preserve useful findings briefly; independent improvements become backlog items.
- Use subscription resources only. Capability requirements precede quota ranking. Unknown usage must stay visibly unknown.
- Treat cancellation, quota exhaustion, authentication, runner failure, and lack of engineering progress as different conditions.
- Never claim that an offline routing simulation proves a live OMP or provider integration.
- Finish with a checked diff and a concise report. Commit, push, release, and advancing the next main task require authorization; an explicit instruction in the current conversation supplies it. Complete already authorized publication without asking again.

## Commands

- `npm test` — behavioral tests, with no provider calls.
- `npm run check` — syntax and behavioral checks.
- `node src/cli.mjs --help` — commands while developing this repository; installed users run `ai-setup`.

## Change boundaries

- Prefer the native executor's sessions, tools, subagents, retry, and usage facilities.
- Keep reusable policy separate from provider transport and GUI adapters.
- Do not store credentials, cookies, raw provider responses, personal paths, or transient session evidence in Git.
- Tests should cover real risks: shared quotas, all applicable windows, stale evidence, repeated side effects, concurrent ownership, and cancellation.
- Explicitly distinguish implemented behavior, mocked verification, and outstanding live acceptance.
- Keep user installation/usage separate from maintainer audits, backlog, and acceptance. The npm package must exclude maintainer material.
