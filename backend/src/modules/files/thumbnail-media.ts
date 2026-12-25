import { spawn } from 'node:child_process'

/**
 * Bounded local media decoding for thumbnails (video frames, HEIC/HEIF).
 *
 * Everything here is defensive by construction:
 * - FFmpeg only ever reads from `pipe:0` (in-memory bytes) and writes to
 *   `pipe:1` (PNG). No file paths, URLs, network, or subresource resolution
 *   are reachable: `-protocol_whitelist pipe` rejects every other protocol,
 *   and `-nostdin` prevents terminal interaction.
 * - `-codec_whitelist` limits decoders to a fixed list of raster video
 *   codecs, which also excludes SVG/librsvg and every other decoder that
 *   could resolve external references or execute delegated helpers.
 * - Input pixel count, thread count, output size and wall-clock time are
 *   all bounded, and the parent AbortSignal (client disconnect + timeout)
 *   kills the child.
 * - Nothing from the child (stderr, argv, input bytes) is ever surfaced in
 *   an error message; callers map every failure to a generic HTTP error.
 */

/** Hard cap on total pixels a single source frame may declare (mirrors sharp). */
export const MAX_INPUT_PIXELS = 40_000_000
/** Hard cap on the PNG intermediate handed to sharp. */
export const MAX_FRAME_BYTES = 16 * 1024 * 1024
/** Default bound on intermediate frame dimensions (for core thumbnails). */
export const MAX_FRAME_EDGE = 1024

// Decoder names (not just codec names): ffmpeg's whitelist matches the
// decoder, so e.g. AV1 needs libdav1d/libaom-av1 listed explicitly.
const CODEC_WHITELIST = 'h264,hevc,mpeg4,vp8,vp9,av1,libdav1d,libaom-av1,mjpeg,libvpx,libvpx-vp9'

export function frameScaleFilter(edge: 384 | typeof MAX_FRAME_EDGE | 1536 = MAX_FRAME_EDGE): string {
  // Downscale-only: fits within the selected bound without enlarging, so small
  // sources keep their native size and huge sources decode-and-shrink in
  // the filter graph before any large buffer exists.
  return `scale=w='min(${edge},iw)':h='min(${edge},ih)':force_original_aspect_ratio=decrease`
}

/**
 * Whether `buf` contains a complete `moov` box (ffmpeg's mov demuxer
 * rejects anything else with "moov atom not found"). Used to decide when a
 * truncated head window needs the tail-synthesis fallback.
 */
export function hasMoovBox(buf: Buffer): boolean {
  return findBoxOffset(buf, 'moov') >= 0
}

function findBoxOffset(buf: Buffer, type: string): number {
  // Scan box headers sequentially from the start of the buffer.
  let offset = 0
  while (offset + 8 <= buf.length) {
    const size32 = buf.readUInt32BE(offset)
    const boxType = Buffer.from(buf.subarray(offset + 4, offset + 8)).toString('latin1')
    let size = size32
    let header = 8
    if (size32 === 1) {
      if (offset + 16 > buf.length) break
      size = Number(buf.readBigUInt64BE(offset + 8))
      header = 16
    } else if (size32 === 0) {
      size = buf.length - offset
    }
    if (!Number.isSafeInteger(size) || size < header) break
    // A box header alone is not a usable moov. A large moov can extend past
    // the head window and must be retrieved from the tail instead.
    if (boxType === type && size32 !== 0 && offset + size <= buf.length) return offset
    offset += size
  }
  return -1
}

interface TopBox { type: string; size: number; offset: number; header: number }

function scanTopBoxes(buf: Buffer, total: number): TopBox[] {
  const boxes: TopBox[] = []
  let offset = 0
  while (offset + 8 <= buf.length) {
    const size32 = buf.readUInt32BE(offset)
    const type = Buffer.from(buf.subarray(offset + 4, offset + 8)).toString('latin1')
    let size = size32
    let header = 8
    if (size32 === 1) {
      if (offset + 16 > buf.length) break
      size = Number(buf.readBigUInt64BE(offset + 8))
      header = 16
    } else if (size32 === 0) {
      size = total - offset
    }
    boxes.push({ type, size, offset, header })
    if (!Number.isFinite(size) || size < header) break
    offset += size
    if (offset >= buf.length) break
  }
  return boxes
}

/**
 * Rewrite a non-faststart MP4/MOV (mdat before moov) into a faststart
 * buffer `prefix + moov + mdat-header + mdat-payload` from two bounded
 * windows of the same file, so ffmpeg can decode the first frame from a
 * pipe without downloading the whole object:
 *
 * - `head` starts at byte 0 and contains the complete first `mdat` header
 *   (its payload may be truncated); `tail` ends at EOF and contains the
 *   complete `moov` box ending exactly at EOF.
 * - Every `stco`/`co64` chunk offset in the relocated `moov` is shifted by
 *   the size delta, keeping sample references valid.
 *
 * Returns null when the windows do not describe such a layout (fragmented
 * files with `moof`, `moov` not at EOF, missing boxes, ...). Callers then
 * fall back to decoding the head window alone (faststart/fragmented) or
 * fail generically. Pure byte rewriting: the payload is never parsed as
 * samples, and sizes are bounds-checked against the supplied buffers.
 */
export function synthesizeFaststart(head: Buffer, tail: Buffer, totalBytes: number): Buffer | null {
  if (head.length < 8 || tail.length < 8 || !Number.isSafeInteger(totalBytes) || totalBytes <= 0 ||
      head.length > totalBytes || tail.length > totalBytes) return null
  const boxes = scanTopBoxes(head, totalBytes)
  const mdat = boxes.find(box => box.type === 'mdat')
  if (!mdat || mdat.offset + mdat.header > head.length) return null

  // Locate the moov box inside the tail window: it must end exactly at EOF.
  let moovStart = -1
  let moovSize = 0
  for (let i = 0; i + 8 <= tail.length; i++) {
    if (Buffer.from(tail.subarray(i + 4, i + 8)).toString('latin1') !== 'moov') continue
    const size32 = tail.readUInt32BE(i)
    let size = size32
    if (size32 === 1) {
      if (i + 16 > tail.length) continue
      size = Number(tail.readBigUInt64BE(i + 8))
    } else if (size32 === 0) {
      size = tail.length - i
    }
    if (!Number.isSafeInteger(size) || size < (size32 === 1 ? 16 : 8)) continue
    if (totalBytes - tail.length + i + size !== totalBytes) continue
    moovStart = i
    moovSize = size
    break
  }
  if (moovStart < 0 || moovStart + moovSize > tail.length) return null

  const moov = Buffer.from(tail.subarray(moovStart, moovStart + moovSize))
  const prefix = head.subarray(0, mdat.offset)
  const payload = head.subarray(mdat.offset + mdat.header)
  // We emit an 8-byte mdat header even if the original used a 16-byte one.
  const delta = moov.length + 8 - mdat.header

  const patchChunkOffsets = (tag: string, entryBytes: 4 | 8) => {
    let searchFrom = 0
    for (;;) {
      const at = moov.indexOf(tag, searchFrom)
      if (at < 0) return true
      if (at + 12 > moov.length) return false
      const entries = moov.readUInt32BE(at + 8)
      // Entries must fit inside the moov buffer; otherwise this is not a
      // well-formed chunk-offset table and we refuse to guess.
      if (!Number.isSafeInteger(entries) || at + 12 + entries * entryBytes > moov.length) return false
      for (let k = 0; k < entries; k++) {
        const entryAt = at + 12 + k * entryBytes
        if (entryBytes === 8) {
          const value = moov.readBigUInt64BE(entryAt) + BigInt(delta)
          if (value < 0n || value > 0xffffffffffffffffn) return false
          moov.writeBigUInt64BE(value, entryAt)
        } else {
          const value = moov.readUInt32BE(entryAt) + delta
          if (!Number.isSafeInteger(value) || value < 0 || value > 0xffffffff) return false
          moov.writeUInt32BE(value, entryAt)
        }
      }
      searchFrom = at + 12 + entries * entryBytes
    }
  }
  if (!patchChunkOffsets('stco', 4) || !patchChunkOffsets('co64', 8)) return null

  const mdatHeader = Buffer.alloc(8)
  const declared = 8 + payload.length
  if (declared > 0xffffffff) return null
  mdatHeader.writeUInt32BE(declared, 0)
  mdatHeader.write('mdat', 4, 'latin1')
  return Buffer.concat([prefix, moov, mdatHeader, payload])
}

function buildArgs(edge: 384 | typeof MAX_FRAME_EDGE | 1536, representative: boolean): string[] {
  return [
    '-hide_banner', '-loglevel', 'error', '-nostdin',
    '-protocol_whitelist', 'pipe',
    '-format_whitelist', 'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm',
    '-filter_threads', '1',
    '-codec_whitelist', CODEC_WHITELIST,
    '-threads', '1',
    '-max_pixels', String(MAX_INPUT_PIXELS),
    '-i', 'pipe:0',
    '-frames:v', '1',
    '-an', '-sn', '-dn',
    // Select from a small batch of downscaled frames, not necessarily the
    // opening (often black) frame. Scaling first bounds thumbnail's buffer.
    '-vf', `${frameScaleFilter(edge)}${representative ? ',thumbnail=n=24' : ''}`,
    '-f', 'image2pipe', '-vcodec', 'png', '-threads', '1', 'pipe:1',
  ]
}

/**
 * Decode the first video frame (or first HEIF image) of `input` to a PNG
 * buffer via ffmpeg. Rejects with a generic Error on any failure — the
 * caller maps it to an HTTP error without leaking child output. Aborts
 * promptly when `signal` fires (client disconnect or caller timeout).
 */
export function decodeFirstFramePng(
  input: Buffer, signal: AbortSignal, edge: typeof MAX_FRAME_EDGE | 1536 = MAX_FRAME_EDGE,
): Promise<Buffer> {
  return decodeFramePng(input, signal, edge, false)
}

/** Choose a representative frame from the available bounded video window. */
export function decodeRepresentativeFramePng(input: Buffer, signal: AbortSignal): Promise<Buffer> {
  return decodeFramePng(input, signal, 384, true)
}

function decodeFramePng(
  input: Buffer, signal: AbortSignal, edge: 384 | typeof MAX_FRAME_EDGE | 1536, representative: boolean,
): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    if (signal.aborted) { reject(new Error('media decode aborted')); return }
    let child
    try {
      child = spawn('ffmpeg', buildArgs(edge, representative), { stdio: ['pipe', 'pipe', 'pipe'] })
    } catch {
      reject(new Error('media decode failed'))
      return
    }

    const chunks: Buffer[] = []
    let produced = 0
    let settled = false
    let overflow = false
    let aborted = false
    let failed = false

    const finish = (fn: () => void) => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', onAbort)
      fn()
    }
    const kill = () => {
      try { child.stdin.destroy() } catch { /* already gone */ }
      try { child.kill('SIGKILL') } catch { /* already gone */ }
    }
    // Keep the caller's render slot until the killed child actually exits.
    const onAbort = () => { aborted = true; kill() }

    signal.addEventListener('abort', onAbort, { once: true })

    child.on('error', () => { failed = true })
    child.stdin.on('error', () => { /* EPIPE after kill: close/error settles */ })
    child.stderr.resume()
    child.stderr.on('error', () => { /* drain */ })

    child.stdout.on('data', (chunk: Buffer) => {
      if (aborted || overflow) return
      produced += chunk.length
      if (produced > MAX_FRAME_BYTES) {
        overflow = true
        kill()
        return
      }
      chunks.push(chunk)
    })
    child.stdout.on('error', () => { /* close settles */ })

    child.on('close', code => {
      if (aborted) return finish(() => reject(new Error('media decode aborted')))
      if (overflow) return finish(() => reject(new Error('media decode too large')))
      if (failed || code !== 0 || produced === 0) return finish(() => reject(new Error('media decode failed')))
      finish(() => resolve(Buffer.concat(chunks, produced)))
    })

    try {
      child.stdin.end(input)
    } catch {
      failed = true
      kill()
    }
  })
}
