import { describe, expect, test } from 'bun:test'
import { transferHeaders, transferUrl } from '../src/modules/verification/direct-url.js'

describe('direct transfer transfer boundaries', () => {
  test('requires HTTPS without URL credentials or fragments', () => {
    expect(transferUrl('https://storage.example/object?signature=secret').protocol).toBe('https:')
    for (const value of ['http://storage.example/object', 'https://user:secret@storage.example/', 'https://storage.example/#secret', 'not a URL']) {
      expect(() => transferUrl(value)).toThrow('Invalid storage transfer URL')
    }
  })

  test('rejects coordinator credentials regardless of header casing', () => {
    for (const name of ['Authorization', 'COOKIE', 'Proxy-Authorization', 'x-transfer-lease']) {
      expect(() => transferHeaders({ [name]: 'secret' })).toThrow('Invalid storage transfer headers')
    }
    expect(transferHeaders({ 'content-type': 'image/png' }).get('content-type')).toBe('image/png')
  })
})
