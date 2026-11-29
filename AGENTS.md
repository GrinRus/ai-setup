# ai-setup

Personal agent setup for local macOS projects, built around existing subscriptions and a lightweight file backlog.

## Work

- Read the active item in `BACKLOG.md`. Agree the approach, then implement and check the agreed task autonomously.
- Keep one main task per project. Delegate bounded independent work; avoid competing edits to the same files.
- Use `AGENTS.md` and `BACKLOG.md` in each project. Keep the active plan and progress in the backlog, without a mandatory separate task/spec/research document.
- Research only a consequential unknown. Preserve useful findings briefly; independent improvements become backlog items.
- Use subscription resources only. Capability requirements precede quota ranking. Unknown usage must stay visibly unknown.
- Treat cancellation, quota exhaustion, authentication, runner failure, and lack of engineering progress as different conditions.
- Never claim that an offline routing simulation proves a live OMP or provider integration.
- Finish with a checked diff and a concise report. Commit, push, release, and advancing the next main task require authorization; an explicit instruction in the current conversation supplies it. Complete already authorized publication without asking again.

## Commands

- `npm test` — behavioral tests, with no provider calls.
- `npm run check` — syntax and behavioral checks.
- `node src/cli.mjs --help` — local setup and inspection commands.

## Change boundaries

- Prefer the native executor's sessions, tools, subagents, retry, and usage facilities.
- Keep reusable policy separate from provider transport and GUI adapters.
- Do not store credentials, cookies, raw provider responses, personal paths, or transient session evidence in Git.
- Tests should cover real risks: shared quotas, all applicable windows, stale evidence, repeated side effects, concurrent ownership, and cancellation.
- Explicitly distinguish implemented behavior, mocked verification, and outstanding live acceptance.
