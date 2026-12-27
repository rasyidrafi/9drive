import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, resolve, sep } from 'node:path'

const event = JSON.parse(readFileSync(0, 'utf8'))
const root = resolve(import.meta.dirname, '..')
const target = event.tool_input?.file_path
if (!target) process.exit(0)
const path = relative(root, resolve(event.cwd ?? root, target)).split(sep).join('/')
const protectedFiles = new Set([
  '.claude/settings.json', '.githooks/pre-commit', '.github/workflows/guardrails.yml',
  '.github/workflows/react-doctor.yml', 'scripts/guardrails.test.mjs', 'scripts/architecture.test.mjs',
  'backend/lint.config.mjs', 'frontend/lint.config.mjs', 'frontend/dom.config.mjs',
  'frontend/doctor.config.json', 'frontend/doctor.policy.mjs', 'frontend/tests/react-diagnostics.test.mjs',
  'biome.jsonc', 'scripts/policy.mjs', 'scripts/architecture.mjs',
  'scripts/lint.config.mjs', 'scripts/native-rules.mjs', 'scripts/agent-lint.mjs',
  'scripts/lint-changes.mjs', 'scripts/lint-changes.test.mjs', 'scripts/lint-fix.mjs',
])
if (event.hook_event_name === 'PreToolUse') {
  if (protectedFiles.has(path)) {
    console.error('Protected lint policy. Report the blocking rule and request a human policy change.')
    process.exit(2)
  }
  process.exit(0)
}
if (event.hook_event_name !== 'PostToolUse' || !/^(backend|frontend)\/src\/.+\.tsx?$/.test(path)) process.exit(0)
const service = path.split('/')[0]
const cwd = join(root, service)
const file = join(root, path)
const key = createHash('sha256').update(JSON.stringify([root, event.session_id, path])).digest('hex')
const directory = join(tmpdir(), `9drive-lint-${key}`)
mkdirSync(directory, { recursive: true, mode: 0o700 })
const counter = join(directory, 'attempts')
const lint = spawnSync(process.execPath, [join(root, 'scripts/lint-fix.mjs'), file], {
  cwd, encoding: 'utf8', timeout: 160_000,
})
if (lint.status === 0) {
  rmSync(counter, { force: true })
  process.exit(0)
}
let attempts = 1
try {
  attempts += Number(readFileSync(counter, 'utf8'))
} catch (error) {
  if (error.code !== 'ENOENT') throw error
}
writeFileSync(counter, String(attempts), { mode: 0o600 })
console.error((lint.stderr || lint.error?.message || '') + (lint.stdout ?? '').slice(0, 6000))
console.error(attempts >= 3 ? `Stop editing ${path} and report the blocker.` : `Fix ${path} (attempt ${attempts}/3).`)
process.exit(2)
