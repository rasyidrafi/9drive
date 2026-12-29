export const RIFF = { headerBytes: 8, tagBytes: 4, bodyOffset: 12 }
export const EXTENDED = { bytes: 10, reserved: 0xc1, animation: 2, alpha: 0x10, width: 4, height: 7 }
export const FIELD_BYTES = 3

function webpChunk(tag: string, payload: Buffer): Buffer {
  const result = Buffer.alloc(RIFF.headerBytes + payload.length + (payload.length & 1))
  result.write(tag, 0, RIFF.tagBytes, 'ascii')
  result.writeUInt32LE(payload.length, RIFF.tagBytes)
  payload.copy(result, RIFF.headerBytes)
  return result
}

export type WebpFrameInput = { width: number; height: number; image: Buffer }

// WHY: Decode one frame, without ICC; blend in the source colour space first.
export function webpFrameInput(frame: WebpFrameInput): Buffer {
  const parts: Buffer[] = [Buffer.from('WEBP')]
  if (frame.image.toString('ascii', 0, RIFF.tagBytes) === 'ALPH') {
    const vp8x = Buffer.alloc(EXTENDED.bytes)
    vp8x[0] = EXTENDED.alpha
    vp8x.writeUIntLE(frame.width - 1, EXTENDED.width, FIELD_BYTES)
    vp8x.writeUIntLE(frame.height - 1, EXTENDED.height, FIELD_BYTES)
    parts.push(webpChunk('VP8X', vp8x))
  }
  parts.push(frame.image)
  const body = Buffer.concat(parts)
  const header = Buffer.alloc(RIFF.headerBytes)
  header.write('RIFF', 0, RIFF.tagBytes, 'ascii')
  header.writeUInt32LE(body.length, RIFF.tagBytes)
  return Buffer.concat([header, body])
}
