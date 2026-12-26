# TypeScript guardrails

Both services use the same policy in `biome.jsonc`, `scripts/eslint.mjs` and
`scripts/architecture.mjs`. The frontend adds the framework-independent React
Doctor recommended preset. No global install or deployment change is required.
Use Node 24. From the application checkout (`9drive/`):

```sh
npm --prefix backend ci --include=dev
npm --prefix backend/src/modules/ai ci
npm --prefix backend run prisma:generate
npm --prefix frontend ci --include=dev
node --test scripts/architecture.test.mjs
```

Generation needs a valid `DATABASE_URL` (a disposable fixture URL works); do not
migrate a live database. Typed lint uses `tsconfig.ai.json` so it checks optional
modules as well as core. Keep testing **both** builds: their extension aliases differ.
When moving an optional frontend entry point, update `vite.config.ts` and
`tsconfig.ai.json` together and check the matching core fallback. A type check
alone will not verify which implementation the production bundle loads.
The image processor is also forked directly as TypeScript in source tests, without
a loader. Use explicit `.ts` extensions for its relative imports; the backend
compiler rewrites them to `.js` for the built worker. Test both entry points when
changing this module graph.

## Local checks

Run in `backend/` or `frontend/`:

- `npm run lint` runs Biome lint then typed ESLint over `src`. Run
  `npm run lint:eslint` independently when Biome fails. Formatting is checked
  separately by `npm run format:check`.
- `npm run lint:fix -- src/path/to/file.ts` applies Biome formatting and safe lint
  fixes, then a small allowlist of ESLint fixes. It reports outstanding findings.
  Inspect the diff. **Do not use unrestricted `eslint --fix`**: the no-comments
  plugin can remove explanations of security constraints and protocol behavior.
- In `backend/`, `npm run typecheck:tests` checks `src` and `tests`, including
  AI and skipped integration fixtures. The no-emit test configuration targets
  ES2024 for Node 24 APIs such as `Promise.withResolvers`; the production
  compiler target is unchanged. This catches stale injected function signatures
  even in branches that the fixture does not exercise at runtime.
- In `frontend/`, `npm run doctor -- --scope changed --base HEAD --include-untracked`
  checks working changes. `npm run doctor -- --scope full` includes project checks
  outside the ESLint plugin. For a local code-only run, append `--no-telemetry --no-supply-chain`; that skips the hosted score and dependency service.
- Run `npm test`, `npm run test:ai`, `npm run build` and `npm run build:ai` as
  applicable. `scripts/verify-ci.sh core` and `scripts/verify-ci.sh ai` provide the
  native media dependencies in Docker; use a disposable checkout.

## Enforcement

`guardrails.yml` runs both Biome lint passes, backend fixture type checking and rule tests. On pull requests,
`node scripts/lint-changes.mjs --base <full-base-SHA>` checks ESLint diagnostics
starting on added or edited lines in the checked-out PR merge. This is a line gate,
not a full clean bill of health: moving existing code can surface old findings,
and a function-level finding may start on an unchanged line. Manual workflow
dispatch runs the full ESLint audit. The separate React Doctor PR report is advisory.

To opt into the repository pre-commit hook, check `git config --get core.hooksPath`
first. If you have no existing hook manager, run `git config --local core.hooksPath .githooks` from `9drive/`. To remove this setting, run `git config --local --unset core.hooksPath`. The hook checks Biome for affected services and ESLint for staged
lines without rewriting the index. Partially staged source must be staged or
stashed before this check. No hook is installed globally.

Claude Code launched at the application root can use `.claude/settings.json`:
Edit/Write/MultiEdit requests targeting lint policy are blocked; after source edits,
`scripts/agent-lint.mjs` applies the focused fixes and sends failures back to the
agent. After three consecutive failures on the same file in one session it requests
human intervention. This is agent feedback, not a security boundary around shell
commands. Other agents should follow [AGENTS.md](../AGENTS.md).

## Policy choices

The [AI lint guide](https://github.com/sneg55/agent-starter/blob/main/guides/lint-rules-for-ai.md)
assigns syntax to Biome and typing, imports, complexity and security to ESLint.
We use `import-x` with the TypeScript resolver for ESLint 10, NodeNext `.js`
specifiers and Vite aliases. The [readability article](https://medium.com/@albro/eslint-as-ai-guardrails-the-rules-that-make-ai-code-readable-8899c71d3446)
supplies stricter parameter, size and literal limits. The [large-codebase guide](https://github.com/sneg55/agent-starter/blob/main/guides/large-codebase-best-practices.md)
adds import direction, flag parsing, nonblocking I/O and startup checks. Necessary
`WHY:`/`DESIGN:` comments and license notices take precedence over a blanket ban.
Keep API field names, Express signatures and database mappings compatible; do not
use rest tuples, casts or meaningless constants merely to satisfy a threshold.
`architecture/max-expanded-params` counts positions destructured from a rest
argument, including skipped positions. An options object is one argument; a
real variadic list is not expanded. Update all internal callers in the same change.

## Reading changed-line results

Use the staged or PR command for the authoritative result. The gate calculates
zero-context ranges one file at a time, so a moved module can count as a new
file even when a repository-wide diff recognizes the rename. Full ESLint,
React Doctor, Biome lint and formatting are separate checks; their counts
should not be added together. See the [structure audit](structure-audit.md)
for the last verified snapshot and known gaps.
