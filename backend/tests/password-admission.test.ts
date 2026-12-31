import assert from 'node:assert/strict'
import { onTestFinished, test } from 'bun:test'
import argon2 from 'argon2'
import { hashPassword, verifyPassword } from '../src/utils/password.js'

test('hash and verify share a bounded queue and release slots even when a worker fails', async () => {
  const hash = argon2.hash
  const verify = argon2.verify
  const gate = Promise.withResolvers<void>()
  let running = 0
  let peak = 0
  async function execute(value: string) {
    running++
    peak = Math.max(peak, running)
    try {
      await gate.promise
      if (value === 'error') throw new Error('fixture worker failure')
    } finally { running-- }
  }
  Reflect.set(argon2, 'hash', async (value: string) => { await execute(value); return 'encoded' })
  Reflect.set(argon2, 'verify', async (_hash: string, value: string) => { await execute(value); return true })
  onTestFinished(() => {
    Reflect.set(argon2, 'hash', hash)
    Reflect.set(argon2, 'verify', verify)
  })
  const jobs = Promise.allSettled([hashPassword('error'), ...Array.from({ length: 9 }, () => verifyPassword('encoded', 'value'))])
  try {
    await assert.rejects(hashPassword('overflow'), { status: 503, code: 'AUTH_PASSWORD_BUSY' })
    assert.equal(running, 2)
  } finally { gate.resolve() }
  const results = await jobs
  assert.equal(results.filter(result => result.status === 'rejected').length, 1)
  assert.equal(peak, 2)
  assert.equal(await hashPassword('after'), 'encoded')
})
