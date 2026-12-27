import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, test } from 'bun:test'

const fixtures = []
afterEach(() => {
  for (const cwd of fixtures.splice(0)) rmSync(cwd, { recursive: true, force: true })
})

function fixture(services) {
  const cwd = mkdtempSync(join(tmpdir(), 'check-core-'))
  fixtures.push(cwd)
  mkdirSync(join(cwd, 'scripts'))
  copyFileSync(new URL('./check-core.mjs', import.meta.url), join(cwd, 'scripts/check-core.mjs'))
  for (const service of services) {
    const dirs = ['src', 'node_modules/typescript/lib']
    if (service === 'frontend') dirs.push('dist')
    for (const dir of dirs) {
      mkdirSync(join(cwd, service, dir), { recursive: true })
    }
    const typescript = `${service}/node_modules/typescript/lib/typescript.js`
    symlinkSync(fileURLToPath(new URL(`../${typescript}`, import.meta.url)), join(cwd, typescript))
  }
  const run = (...args) => spawnSync(process.execPath, ['scripts/check-core.mjs', ...args], { cwd, encoding: 'utf8' })
  return { cwd, run }
}

test('backend core check works alone without build output', () => {
  const { run } = fixture(['backend'])
  const clean = run('backend')
  assert.equal(clean.status, 0, clean.stderr)
})

test('only the backend bootstrap may reference the optional TypeScript entry', () => {
  const { cwd, run } = fixture(['backend'])
  const reference = `void import('./modules/ai/index.ts')`
  writeFileSync(join(cwd, 'backend/src/app.ts'), reference)
  const clean = run('backend')
  assert.equal(clean.status, 0, clean.stderr)

  writeFileSync(join(cwd, 'backend/src/other.ts'), reference)
  assert.match(run('backend').stderr, /other\.ts imports .* across the core boundary/)
  rmSync(join(cwd, 'backend/src/other.ts'))

  writeFileSync(join(cwd, 'backend/src/app.ts'), reference.replace('index.ts', 'index.js'))
  assert.match(run('backend').stderr, /app\.ts imports .* across the core boundary/)
})

test('frontend core check works alone and rejects bundled AI', () => {
  const { cwd, run } = fixture(['frontend'])
  const clean = run('frontend')
  assert.equal(clean.status, 0, clean.stderr)
  writeFileSync(join(cwd, 'frontend/dist/main.js'), '"/system/ai"')
  const dirty = run('frontend')
  assert.equal(dirty.status, 1)
  assert.match(dirty.stderr, /AI bundled/)
})

test('default core check inspects both installs and rejects unknown targets', () => {
  const { cwd, run } = fixture(['backend', 'frontend'])
  assert.match(run('unknown').stderr, /Usage:/)
  for (const service of ['backend', 'frontend']) {
    const redis = join(cwd, service, 'node_modules/redis')
    mkdirSync(redis)
    assert.match(run().stderr, new RegExp(`redis installed in ${service}`))
    rmSync(redis, { recursive: true })
  }
})
