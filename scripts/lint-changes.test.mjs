import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

test('batched patches retain literal paths, renamed lines and staged isolation', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'lint-changes-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const env = { PATH: process.env.PATH, HOME: cwd, GIT_CONFIG_NOSYSTEM: '1' }
  const options = { cwd, env, encoding: 'utf8' }
  const git = (...args) => execFileSync('git', args, options).trim()
  const lint = (...args) => spawnSync(process.execPath, ['scripts/lint-changes.mjs', ...args], options)
  const write = (file, content) => writeFileSync(join(cwd, file), content)
  git('init', '--quiet', '--template=')
  mkdirSync(join(cwd, 'backend/src'), { recursive: true })
  write('backend/src/old.ts', 'first\nsecond\n')
  write('backend/src/[a] b.ts', 'first\nsecond\n')
  git('add', 'backend/src')
  git('-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture')
  const base = git('rev-parse', 'HEAD')
  git('mv', 'backend/src/old.ts', 'backend/src/new.ts')
  write('backend/src/[a] b.ts', 'first\nchanged\n')
  git('add', 'backend/src')

  mkdirSync(join(cwd, 'scripts'))
  for (const file of ['lint-changes.mjs', 'eslint.mjs', 'architecture.mjs']) {
    copyFileSync(join(import.meta.dirname, file), join(cwd, 'scripts', file))
  }
  mkdirSync(join(cwd, 'backend/node_modules/@biomejs/biome/bin'), { recursive: true })
  write('backend/node_modules/@biomejs/biome/bin/biome', 'console.log("Biome")')
  write('backend/node_modules/eslint.js', `
    exports.ESLint = class {
      lintFiles(files) {
        return files.reverse().map(filePath => ({ filePath,
          messages: [1, 2].map(line => ({ line, severity: 2, message: 'finding' })),
        }))
      }
    }
  `)
  const staged = lint('--staged')
  assert.equal(staged.status, 1)
  assert.match(staged.stdout, /Biome/)
  assert.deepEqual(staged.stderr.trim().split('\n'), [
    'backend/src/new.ts:1:1 lint finding',
    'backend/src/new.ts:2:1 lint finding',
    'backend/src/[a] b.ts:2:1 lint finding',
  ])
  write('backend/src/[a] b.ts', 'unstaged\n')
  const partial = lint('--staged')
  assert.match(partial.stderr, /Partially staged source/)
  assert.equal(partial.stdout, '')
  git('-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'changes')
  const committed = lint('--base', base)
  assert.equal(committed.stderr, staged.stderr)
  assert.equal(committed.stdout, '')
})
