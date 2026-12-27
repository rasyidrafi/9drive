# TypeScript guardrails

Use Bun 1.5.0. Both services use Biome and native typed Bun lint. The
frontend adds DOM assertion lint and a separate React Doctor configuration.
Shared policy lives in `biome.jsonc`, `scripts/lint.config.mjs`,
`scripts/policy.mjs` and `scripts/native-rules.mjs`.

## Setup

From each affected service (`backend/` or `frontend/`):

```sh
../scripts/safe-check.sh bun install --frozen-lockfile
```

In `backend/`, also generate Prisma with a disposable fixture URL (never
migrate a live database). Pass the URL inside the wrapped command because
the user systemd service does not inherit arbitrary shell variables:

```sh
../scripts/safe-check.sh env DATABASE_URL=mysql://fixture:fixture@127.0.0.1:1/unused bun run prisma:generate
```

Install the separate backend AI dependencies when checking optional AI or
running full typed backend lint (`tsconfig.ai.json` includes those modules):

```sh
# backend/
../scripts/safe-check.sh bun install --cwd src/modules/ai --frozen-lockfile
```

## Local checks

Run only tests affected by the change. `bun run test` without a file fails
intentionally. Use explicit paths, including `tests/ai/` for affected optional
AI behavior:

```sh
# frontend/
../scripts/safe-check.sh bun run test -- tests/video-player.test.mjs
# backend/
../scripts/safe-check.sh bun run test -- tests/google-startup.test.ts
```

Reserve `test:1`, `test:2`, backend `test:3`, and `test:ai` for CI or
explicitly requested full runs. Backend tests use `9drive-video` on PATH
or build it in a temporary directory with a C compiler, pkg-config and FFmpeg
development libraries.

From the affected service, prefix each command below with
`../scripts/safe-check.sh` and run one at a time:

- `bun run lint` runs Biome, typed Bun lint, and (frontend only) DOM assertion
  lint. Run `bun run lint:biome`, `bun run lint:bun`, or frontend
  `bun run lint:dom` independently to isolate findings.
- For a fast feedback loop on source edits, run `bun run lint:changed`.
  It runs typed Bun lint and TypeScript diagnostics on source files selected
  relative to `HEAD`. It does not replace Biome or DOM lint, and can miss
  problems in unchanged callers or effects of changes to shared types,
  configuration, or dependencies. To force a full typed Bun check, run
  `bun run lint:bun` (no changed-file filter); use `bun run lint` for all
  service lint checks.
- For incremental project-wide TypeScript checks during development, run
  `bun run typecheck` for core and `bun run typecheck:ai` when optional AI
  or shared types used by AI are affected. These reuse build information;
  they do not run lint rules.
- `bun run format:check` checks formatting separately. Use
  `bun run lint:fix -- src/path/to/file.ts` for focused fixes; inspect the diff
  and rerun the check. Do not blanket-autofix or weaken policy to clear findings.
- Backend `bun run typecheck:tests` checks fixture signatures, including optional
  AI and skipped integration fixtures that may not execute at runtime.
- Frontend `bun run doctor:local` checks changes relative to `HEAD`;
  `bun run doctor` scans all frontend source. Both use native Bun lint with
  `frontend/doctor.config.json`. Bun 1.5 exposes its native JSX accessibility
  and React rules through this JSON config format. The small local
  React policy adds checks for direct effect resource cleanup, raw HTML,
  unstable keys and numeric JSX conditions. Cleanup checking does not prove
  every control-flow path or follow external helpers. This is a lint check,
  not a full React Doctor ruleset or a health score.
  Profile expensive renders before memoizing props. Inline callbacks, JSX and
  literals are not by themselves performance defects. We also avoid blanket
  export splitting for Fast Refresh and tag substitutions that turn status
  messages into form outputs or labelled control groups into select optgroups.
  The label check recognizes `Input`, which renders a native input.
- Use `bun run build` for affected core changes and `bun run build:ai` when
  optional AI is affected. Check both frontend builds when changing extension
  aliases, optional entry points or fallbacks. Keep `vite.config.ts` and
  `tsconfig.ai.json` aligned: type checking alone cannot confirm which module
  the production bundle loads.

The wrapper shares four admission slots across checkouts under the same user
systemd manager. Single-file tests and Biome/DOM lint take one slot (1 GiB soft,
1.5 GiB hard, 150% CPU); full/typed lint (including `bun run lint:changed`),
Doctor and recognized service typechecks take two (2 GiB
soft, 3 GiB hard, 200% CPU); builds, installs, fixes and everything else take
all four at the heavier limits. Use `bun run typecheck` or `bun run typecheck:ai`
in either service; the backend also recognizes `bun run typecheck:core` and
`bun run typecheck:tests`. Exact invocations lock the incremental cache before
claiming slots; backend `typecheck` and `typecheck:core` share one cache. Each check has no swap, 128 tasks, at most
300 seconds after admission and a 900-second startup limit including queueing.
Missing resource controls are errors, not a reason to run uncapped. See
[AGENTS.md](../AGENTS.md) for failure handling.

## Enforcement

`guardrails.yml` runs repository policy tests, backend fixture type checking,
Biome, DOM assertions and full typed Bun lint. Full lint covers unchanged
callers affected by type or configuration changes. Guardrails also runs
`bun run doctor --quiet` across all frontend source: React lint errors fail
CI, and warnings are omitted from this check. The separate, nonblocking
React Doctor workflow reports findings only in files changed relative to the
PR base SHA (`bun run doctor --changed=<base-sha>`).

To opt into pre-commit checks, run `git config --get core.hooksPath` first.
If no hook manager or pre-commit hook is configured, run
`git config --local core.hooksPath .githooks` from the application root.
Undo with `git config --local --unset core.hooksPath`. The hook runs Biome
on staged sources and gates typed Bun lint findings on staged lines without
rewriting the index. Stage or stash remaining changes to partially staged files.

For committed changes, run `./scripts/safe-check.sh bun scripts/lint-changes.mjs --base <full-base-SHA>`
from the application root. Rename destinations count as new lines. Do not add
together counts from typed lint, React Doctor, Biome lint and formatting.

Claude Code can use `.claude/settings.json` and `scripts/agent-lint.mjs` for
policy protection and focused feedback. This is not a security boundary around
shell commands. After three failed repair attempts on the same file, report the
blocker instead of disabling rules. Preserve necessary security and protocol
comments, and keep API fields, framework signatures and database mappings
compatible when addressing findings.
