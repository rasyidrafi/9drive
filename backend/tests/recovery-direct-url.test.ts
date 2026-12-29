import { describe, expect, test } from 'bun:test'
import { recoveryDirectHeaders, recoveryDirectUrl } from '../src/modules/recovery/direct-url.js'

describe('direct recovery transfer boundaries', () => {
  test('requires HTTPS without URL credentials or fragments', () => {
    expect(recoveryDirectUrl('https://storage.example/object?signature=secret').protocol).toBe('https:')
    for (const value of ['http://storage.example/object', 'https://user:secret@storage.example/', 'https://storage.example/#secret', 'not a URL']) {
      expect(() => recoveryDirectUrl(value)).toThrow('Invalid recovery transfer URL')
    }
  })

  test('rejects coordinator credentials regardless of header casing', () => {
    for (const name of ['Authorization', 'COOKIE', 'Proxy-Authorization', 'x-recovery-lease']) {
      expect(() => recoveryDirectHeaders({ [name]: 'secret' })).toThrow('Invalid recovery transfer headers')
    }
    expect(recoveryDirectHeaders({ 'content-type': 'image/png' }).get('content-type')).toBe('image/png')
  })
})
