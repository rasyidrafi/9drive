import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, test } from 'bun:test'

let cwd
afterEach(() => {
  if (cwd) rmSync(cwd, { recursive: true, force: true })
})

test('batched patches retain literal paths, renamed lines and staged isolation', () => {
  cwd = mkdtempSync(join(tmpdir(), 'lint-changes-'))
  const env = { PATH: process.env.PATH, HOME: cwd, GIT_CONFIG_NOSYSTEM: '1' }
  const options = { cwd, env, encoding: 'utf8' }
  const git = (...args) => execFileSync('git', args, options).trim()
  const lint = (args, fixture = '') => spawnSync(process.execPath,
    ['--preload', './scripts/mock-lint.mjs', 'scripts/lint-changes.mjs', ...args],
    { ...options, env: { ...env, LINT_FIXTURE: fixture } })
  const write = (file, content) => writeFileSync(join(cwd, file), content)
  git('init', '--quiet', '--template=')
  mkdirSync(join(cwd, 'backend/src'), { recursive: true })
  mkdirSync(join(cwd, 'frontend/src'), { recursive: true })
  write('frontend/src/[view].tsx', 'first\nsecond\nthird\n')
  write('backend/src/old.ts', 'first\nsecond\n')
  write('backend/src/[a] b.ts', 'first\nsecond\n')
  git('add', 'backend/src', 'frontend/src')
  git('-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture')
  const base = git('rev-parse', 'HEAD')
  git('mv', 'backend/src/old.ts', 'backend/src/new.ts')
  write('backend/src/[a] b.ts', 'first\nchanged\n')
  write('frontend/src/[view].tsx', 'first\nchanged\nthird\n')
  git('add', 'backend/src', 'frontend/src')

  mkdirSync(join(cwd, 'scripts'))
  copyFileSync(join(import.meta.dirname, 'lint-changes.mjs'), join(cwd, 'scripts/lint-changes.mjs'))
  mkdirSync(join(cwd, 'backend/node_modules/@biomejs/biome/bin'), { recursive: true })
  write('backend/node_modules/@biomejs/biome/bin/biome', 'console.log("Biome")')
  mkdirSync(join(cwd, 'frontend/node_modules/@biomejs/biome/bin'), { recursive: true })
  write('frontend/node_modules/@biomejs/biome/bin/biome', 'console.log("Biome")')
  write('scripts/mock-lint.mjs', `
    import assert from 'node:assert/strict'
    const spawn = Bun.spawnSync
    Bun.spawnSync = (args, options) => {
      if (args[1] !== 'lint') return spawn(args, options)
      assert.deepEqual(args.slice(2, 6), ['--no-script', '--no-inline-config', '-f', 'json'])
      if (args.includes('doctor.config.json')) {
        assert.deepEqual(args.slice(6, 10), ['-c', 'doctor.config.json', '--quiet', '--'])
        const diagnostics = [1, 2, 3].map(line => ({ filename: 'src/[view].tsx', code: 'react(rule)',
          message: 'React finding', severity: line === 3 ? 'warning' : 'error',
          labels: [{ span: { line: Math.min(line, 2), column: 4 } }],
        }))
        if (process.env.LINT_FIXTURE === 'old-react-error') diagnostics.splice(1, 1)
        return { stdout: Buffer.from(JSON.stringify({ diagnostics, number_of_files: 1 })), exitCode: 1 }
      }
      assert.deepEqual(args.slice(6, 12), ['--type-aware', '--tsconfig', 'tsconfig.ai.json', '-c', 'lint.config.mjs', '--'])
      const backend = options.cwd.endsWith('/backend')
      const reportsBackendErrors = backend && process.env.LINT_FIXTURE !== 'old-react-error'
      const results = args.slice(12).reverse().map(filePath => ({ filePath,
        messages: reportsBackendErrors ? [1, 2].map(line => ({ line, severity: 2, message: 'finding' })) : [],
      }))
      if (process.env.LINT_FIXTURE === 'skipped' && !backend) results.pop()
      return { stdout: Buffer.from(JSON.stringify(results)), exitCode: reportsBackendErrors ? 1 : 0 }
    }
  `)
  const staged = lint(['--staged'])
  assert.equal(staged.status, 1)
  assert.match(staged.stdout, /Biome/)
  assert.deepEqual(staged.stderr.trim().split('\n'), [
    'backend/src/new.ts:1:1 lint finding',
    'backend/src/new.ts:2:1 lint finding',
    'backend/src/[a] b.ts:2:1 lint finding',
    'frontend/src/[view].tsx:2:4 react(rule) React finding',
  ])
  const skipped = lint(['--staged'], 'skipped')
  assert.equal(skipped.status, 1)
  assert.match(skipped.stderr, /Typed Bun lint skipped requested files: frontend\/src\/\[view\]\.tsx/)
  const oldReactError = lint(['--staged'], 'old-react-error')
  assert.equal(oldReactError.status, 0)
  assert.equal(oldReactError.stderr, '')
  write('backend/src/[a] b.ts', 'unstaged\n')
  const partial = lint(['--staged'])
  assert.equal(partial.status, 1)
  assert.match(partial.stderr, /Partially staged source/)
  assert.equal(partial.stdout, '')
  git('-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'changes')
  const committed = lint(['--base', base])
  assert.equal(committed.status, 1)
  assert.deepEqual(committed.stderr.trim().split('\n'), staged.stderr.trim().split('\n').slice(0, -1))
  assert.equal(committed.stdout, '')
})
