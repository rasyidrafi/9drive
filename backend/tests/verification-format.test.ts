import { expect, test } from 'bun:test'
import { verificationFormat } from '../src/modules/verification/verification-format.js'

function identify(...chunks: Buffer[]) {
  const reader = verificationFormat()
  for (const chunk of chunks) reader.update(chunk)
  return reader.result()
}

test('verification detects late BMFF video handlers at every split without mislabeling audio', () => {
  const header = Buffer.from('0000ftypisom')
  const body = Buffer.alloc(65536)
  const video = Buffer.from('hdlr00000000vide')
  for (let split = 0; split <= video.length; split++) {
    expect(identify(header, body, video.subarray(0, split), video.subarray(split))).toBe('video/mp4')
  }
  expect(identify(...Array.from(Buffer.concat([header, video]), byte => Buffer.from([byte])))).toBe('video/mp4')
  expect(identify(header, Buffer.from('hdlr00000000soun'))).toBeUndefined()
  expect(identify(Buffer.from('0000ftypM4A '))).toBe('audio/mp4')
  expect(identify(Buffer.from('0000ftypqt  '), video)).toBe('video/quicktime')
})

test('verification distinguishes still and video containers from other formats', () => {
  const ebml = Buffer.from('1a45dfa3', 'hex')
  expect(identify(Buffer.from('89504e470d0a1a0a', 'hex'))).toBe('image/png')
  expect(identify(Buffer.from('GIF89a'))).toBe('image/gif')
  expect(identify(Buffer.from('0000ftypmif1'))).toBe('image/heif')
  expect(identify(Buffer.from('0000ftypavif'))).toBe('image/avif')
  expect(identify(ebml, Buffer.from('webmV_VP9'))).toBe('video/webm')
  expect(identify(ebml, Buffer.from('V_MPEG4/ISO/AVC'))).toBe('video/x-matroska')
  expect(identify(ebml, Buffer.from('webmA_OPUS'))).toBeUndefined()
  expect(identify(Buffer.from('ID3'))).toBe('audio/mpeg')
  expect(identify(Buffer.from('RIFF0000WAVE'))).toBe('audio/wav')
  expect(identify(Buffer.from('504b0304', 'hex'))).toBe('application/zip')
  expect(identify(Buffer.from('%PDF-1.7'))).toBe('application/pdf')
  expect(identify(Buffer.from('GIF89a%PDF-1.7'))).toBeUndefined()
  expect(identify(Buffer.alloc(0))).toBeUndefined()
})
