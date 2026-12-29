import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const modulePath = fileURLToPath(new URL('../src/config/env.ts', import.meta.url))

function parseEnv(value?: string) {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    DATABASE_URL: 'mysql://test:test@localhost/test',
    FRONTEND_URL: 'http://localhost',
    JWT_ACCESS_SECRET: 'test-only'.repeat(4),
    TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
  }
  if (value !== undefined) env.MAX_UPLOAD_BYTES = value
  return spawnSync(process.execPath, ['-e', `import { env } from ${JSON.stringify(modulePath)}; process.stdout.write(String(env.MAX_UPLOAD_BYTES))`], { cwd: '/tmp', env, encoding: 'utf8' })
}

test('upload default is 10 GiB and invalid unsafe configuration fails closed', () => {
  const defaultValue = parseEnv()
  assert.equal(defaultValue.status, 0)
  assert.ok(defaultValue.stdout.endsWith('10737418240'))
  for (const value of ['0', '-1', '1.5', '9007199254740991']) {
    assert.notEqual(parseEnv(value).status, 0)
  }
  const explicit = parseEnv('10737418241')
  assert.equal(explicit.status, 0)
  assert.ok(explicit.stdout.endsWith('10737418241'))
})
