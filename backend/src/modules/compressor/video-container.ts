import { open } from 'node:fs/promises'

// This is deliberately a small, closed subset of ISO BMFF, not a general MP4
// parser. In particular, unknown boxes might contain GPS, XMP, auxiliary
// tracks or other information libavformat would silently discard.
const MAX_MOOV_BYTES = 16 * 1024 * 1024
const MAX_BOXES = 20_000
const TEXT_TAGS: Record<string, string> = {
  '©nam': 'title', '©ART': 'artist', aART: 'album_artist', '©alb': 'album',
  '©day': 'date', '©cmt': 'comment', '©gen': 'genre', '©wrt': 'composer',
  cprt: 'copyright', desc: 'description', ldes: 'synopsis', '©too': 'encoder',
}

class UnsupportedContainer extends Error {}
function unsupported(): never { throw new UnsupportedContainer() }

interface Box { type: string; start: number; data: number; end: number }

function boxes(buffer: Buffer, start: number, end: number, counter: { value: number }): Box[] {
  const result: Box[] = []
  for (let pos = start; pos < end;) {
    if (++counter.value > MAX_BOXES || end - pos < 8) unsupported()
    const shortSize = buffer.readUInt32BE(pos)
    let size = shortSize, header = 8
    if (shortSize === 1) {
      if (end - pos < 16) unsupported()
      const large = buffer.readBigUInt64BE(pos + 8)
      if (large > BigInt(Number.MAX_SAFE_INTEGER)) unsupported()
      size = Number(large); header = 16
    } else if (shortSize === 0) size = end - pos
    if (size < header || size > end - pos) unsupported()
    result.push({ type: buffer.toString('latin1', pos + 4, pos + 8), start: pos, data: pos + header, end: pos + size })
    pos += size
  }
  return result
}

function checkTypes(list: Box[], allowed: string[], required: string[] = []): void {
  if (list.some(box => !allowed.includes(box.type))) unsupported()
  for (const type of required) if (list.filter(box => box.type === type).length !== 1) unsupported()
}

function children(buffer: Buffer, box: Box, counter: { value: number }, skip = 0): Box[] {
  if (box.end - box.data < skip) unsupported()
  return boxes(buffer, box.data + skip, box.end, counter)
}

function inspectMoov(buffer: Buffer): { tags: Record<string, string>; tracks: number } {
  const counter = { value: 0 }
  const tags: Record<string, string> = Object.create(null)
  const moov = boxes(buffer, 0, buffer.length, counter)
  checkTypes(moov, ['mvhd', 'trak', 'udta', 'free'], ['mvhd'])
  if (moov.filter(box => box.type === 'free').some(box => buffer.subarray(box.data, box.end).some(byte => byte !== 0))) unsupported()
  if (moov.filter(box => box.type === 'udta').length > 1) unsupported()
  const tracks = moov.filter(box => box.type === 'trak')
  if (!tracks.length || tracks.length > 8) unsupported()
  for (const trak of tracks) {
    const parts = children(buffer, trak, counter)
    checkTypes(parts, ['tkhd', 'mdia', 'edts'], ['tkhd', 'mdia'])
    if (parts.filter(box => box.type === 'edts').length > 1) unsupported()
    for (const edts of parts.filter(box => box.type === 'edts')) {
      const edits = children(buffer, edts, counter)
      checkTypes(edits, ['elst'], ['elst'])
      const elst = edits[0]
      if (elst.end - elst.data < 8) unsupported()
      const version = buffer[elst.data], count = buffer.readUInt32BE(elst.data + 4)
      const entrySize = version === 0 ? 12 : version === 1 ? 20 : 0
      if (!entrySize || count !== 1 || elst.end - elst.data !== 8 + entrySize ||
          buffer.readInt16BE(elst.end - 4) !== 1 || buffer.readInt16BE(elst.end - 2) !== 0) unsupported()
    }
    const mdia = children(buffer, parts.find(box => box.type === 'mdia')!, counter)
    checkTypes(mdia, ['mdhd', 'hdlr', 'minf'], ['mdhd', 'hdlr', 'minf'])
    const minf = children(buffer, mdia.find(box => box.type === 'minf')!, counter)
    checkTypes(minf, ['vmhd', 'smhd', 'dinf', 'stbl'], ['dinf', 'stbl'])
    if (minf.filter(box => box.type === 'vmhd' || box.type === 'smhd').length !== 1) unsupported()
    const dinf = children(buffer, minf.find(box => box.type === 'dinf')!, counter)
    checkTypes(dinf, ['dref'], ['dref'])
    const dref = dinf[0]
    if (dref.end - dref.data < 8 || buffer.readUInt32BE(dref.data + 4) !== 1) unsupported()
    const refs = children(buffer, dref, counter, 8)
    // Only self-contained media; never follow a URL or local data reference.
    if (refs.length !== 1 || refs[0].type !== 'url ' || refs[0].end - refs[0].data !== 4 ||
        buffer.readUInt32BE(refs[0].data) !== 1) unsupported()
    const stbl = children(buffer, minf.find(box => box.type === 'stbl')!, counter)
    checkTypes(stbl, ['stsd', 'stts', 'ctts', 'stss', 'stsc', 'stsz', 'stco', 'co64', 'sgpd', 'sbgp'],
      ['stsd', 'stts', 'stsc', 'stsz'])
    if (stbl.filter(box => box.type === 'stco' || box.type === 'co64').length !== 1 ||
        ['ctts', 'stss', 'sgpd', 'sbgp'].some(type => stbl.filter(box => box.type === type).length > 1)) unsupported()
    // AAC priming/roll recovery is technical metadata; other sample groups
    // may encode unhandled auxiliary or timing information.
    for (const group of stbl.filter(box => box.type === 'sgpd' || box.type === 'sbgp')) {
      if (group.end - group.data < 8 || buffer.toString('ascii', group.data + 4, group.data + 8) !== 'roll') unsupported()
    }
    const stsd = stbl.find(box => box.type === 'stsd')!
    if (stsd.end - stsd.data < 8 || buffer.readUInt32BE(stsd.data + 4) !== 1) unsupported()
    const entries = children(buffer, stsd, counter, 8)
    if (entries.length !== 1) unsupported()
    const entry = entries[0]
    let sub: Box[]
    if (entry.type === 'avc1') {
      sub = children(buffer, entry, counter, 78)
      checkTypes(sub, ['avcC', 'pasp', 'colr', 'btrt'], ['avcC'])
      for (const color of sub.filter(box => box.type === 'colr')) {
        const type = buffer.toString('ascii', color.data, color.data + 4)
        if ((type === 'nclx' && color.end - color.data !== 11) ||
            (type === 'nclc' && color.end - color.data !== 10) || !['nclx', 'nclc'].includes(type)) unsupported()
      }
    } else if (entry.type === 'mp4a') {
      if (entry.end - entry.data < 28 || buffer.readUInt16BE(entry.data + 8) !== 0) unsupported()
      sub = children(buffer, entry, counter, 28)
      checkTypes(sub, ['esds', 'btrt'], ['esds'])
    } else unsupported()
    if (sub.some(box => sub.filter(other => other.type === box.type).length !== 1)) unsupported()
  }
  for (const udta of moov.filter(box => box.type === 'udta')) {
    const udtaBoxes = children(buffer, udta, counter)
    checkTypes(udtaBoxes, ['meta'], ['meta'])
    const meta = children(buffer, udtaBoxes[0], counter, 4)
    checkTypes(meta, ['hdlr', 'ilst'], ['hdlr', 'ilst'])
    const list = children(buffer, meta.find(box => box.type === 'ilst')!, counter)
    for (const item of list) {
      const key = TEXT_TAGS[item.type]
      if (!key || Object.hasOwn(tags, key)) unsupported()
      const values = children(buffer, item, counter)
      if (values.length !== 1 || values[0].type !== 'data') unsupported()
      const value = values[0]
      if (value.end - value.data < 8 || buffer.readUInt32BE(value.data) !== 1 || buffer.readUInt32BE(value.data + 4) !== 0) unsupported()
      try { tags[key] = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(value.data + 8, value.end)) } catch { unsupported() }
      if (tags[key].includes('\0')) unsupported()
    }
  }
  return { tags, tracks: tracks.length }
}

/** Only accept boxes for which this worker can account for possible metadata. */
export async function inspectVideoContainer(path: string, size: number): Promise<{ tags: Record<string, string>; tracks: number } | null> {
  const file = await open(path, 'r')
  try {
    let at = 0, count = 0, ftyp = false, mdat = false
    let moov: Buffer | undefined
    while (at < size) {
      if (++count > MAX_BOXES || size - at < 8) unsupported()
      const header = Buffer.alloc(16)
      const { bytesRead } = await file.read(header, 0, Math.min(16, size - at), at)
      if (bytesRead < 8) unsupported()
      const shortSize = header.readUInt32BE(0), type = header.toString('latin1', 4, 8)
      let length = shortSize, headerSize = 8
      if (shortSize === 1) {
        if (bytesRead < 16) unsupported()
        const large = header.readBigUInt64BE(8)
        if (large > BigInt(Number.MAX_SAFE_INTEGER)) unsupported()
        length = Number(large); headerSize = 16
      } else if (shortSize === 0) length = size - at
      if (length < headerSize || length > size - at) unsupported()
      if (type === 'ftyp') {
        if (ftyp || length < headerSize + 8 || length > 1024) unsupported()
        const data = Buffer.alloc(length - headerSize)
        if ((await file.read(data, 0, data.length, at + headerSize)).bytesRead !== data.length) unsupported()
        if (!['isom', 'iso2', 'mp41', 'mp42', 'avc1', 'qt  '].includes(data.toString('ascii', 0, 4))) unsupported()
        ftyp = true
      } else if (type === 'mdat') mdat = true
      else if (type === 'moov') {
        if (moov || length - headerSize > MAX_MOOV_BYTES) unsupported()
        moov = Buffer.alloc(length - headerSize)
        if ((await file.read(moov, 0, moov.length, at + headerSize)).bytesRead !== moov.length) unsupported()
      } else if (['free', 'skip', 'wide'].includes(type)) {
        // Padding is not metadata only when it is actually empty. Never throw
        // away opaque data hidden in an otherwise ignored free/skip box.
        const padding = length - headerSize
        if (padding > 1024 * 1024) unsupported()
        if (padding) {
          const data = Buffer.alloc(padding)
          if ((await file.read(data, 0, padding, at + headerSize)).bytesRead !== padding || data.some(byte => byte !== 0)) unsupported()
        }
      } else unsupported()
      at += length
    }
    if (!ftyp || !mdat || !moov) unsupported()
    return inspectMoov(moov)
  } catch (error) {
    if (error instanceof UnsupportedContainer) return null
    throw error
  } finally { await file.close() }
}
