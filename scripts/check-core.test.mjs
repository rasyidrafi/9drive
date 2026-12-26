import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

function fixture(t, services) {
  const cwd = mkdtempSync(join(tmpdir(), 'check-core-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  mkdirSync(join(cwd, 'scripts'))
  copyFileSync(new URL('./check-core.mjs', import.meta.url), join(cwd, 'scripts/check-core.mjs'))
  for (const service of services) {
    for (const dir of ['src', 'dist', 'node_modules/typescript/lib']) {
      mkdirSync(join(cwd, service, dir), { recursive: true })
    }
    // No source files: only module resolution and build output selection are under test.
    writeFileSync(join(cwd, service, 'node_modules/typescript/lib/typescript.js'), 'module.exports = {}')
  }
  const run = (...args) => spawnSync(process.execPath, ['scripts/check-core.mjs', ...args], { cwd, encoding: 'utf8' })
  return { cwd, run }
}

for (const service of ['backend', 'frontend']) {
  test(`${service} core check works alone and rejects its own AI output`, t => {
    const { cwd, run } = fixture(t, [service])
    const clean = run(service)
    assert.equal(clean.status, 0, clean.stderr)
    if (service === 'backend') mkdirSync(join(cwd, 'backend/dist/modules/ai'), { recursive: true })
    else writeFileSync(join(cwd, 'frontend/dist/main.js'), '"/system/ai"')
    const dirty = run(service)
    assert.equal(dirty.status, 1)
    assert.match(dirty.stderr, /AI emitted|AI bundled/)
  })
}

test('default core check inspects both installs and rejects unknown targets', t => {
  const { cwd, run } = fixture(t, ['backend', 'frontend'])
  assert.match(run('unknown').stderr, /Usage:/)
  for (const service of ['backend', 'frontend']) {
    const redis = join(cwd, service, 'node_modules/redis')
    mkdirSync(redis)
    assert.match(run().stderr, new RegExp(`redis installed in ${service}`))
    rmSync(redis, { recursive: true })
  }
})
