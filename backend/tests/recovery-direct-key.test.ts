import { describe, expect, test } from 'bun:test'
import { recoveryObjectKey } from '../src/modules/recovery/direct-key.js'

describe('recovery object key', () => {
  test('isolates owner, file and artifact scopes', () => {
    const artifact = 'a'.repeat(64)
    const file = { userId: 'owner', id: 'file' }
    const key = recoveryObjectKey(file, artifact)
    expect(key).toMatch(/^\.9drive-private\/recovery-v1\/[a-f0-9]{64}\/[a-f0-9]{64}\/[a-f0-9]{64}$/)
    expect(recoveryObjectKey(file, artifact)).toBe(key)
    expect(recoveryObjectKey({ ...file, userId: 'other' }, artifact)).not.toBe(key)
    expect(recoveryObjectKey({ ...file, id: 'other' }, artifact)).not.toBe(key)
    expect(recoveryObjectKey(file, 'b'.repeat(64))).not.toBe(key)
  })

  test('rejects malformed artifacts and empty scopes', () => {
    expect(() => recoveryObjectKey({ userId: 'owner', id: 'file' }, '../object')).toThrow()
    expect(() => recoveryObjectKey({ userId: 'owner', id: 'file' }, 'A'.repeat(64))).toThrow()
    expect(() => recoveryObjectKey({ userId: '', id: 'file' }, 'a'.repeat(64))).toThrow()
  })
})
