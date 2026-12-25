import { unsafe } from './validate-io.js'

// A closed, independently parsed ISO-BMFF subset. ffprobe does not expose
// all metadata/auxiliary boxes, so an unknown box is not safe to discard.
type Box = { type: string; data: number; end: number }
export interface MovieFacts { tracks: number; tags: Record<string, string> }

export function inspectMoov(data: Buffer, relocation?: { start: bigint; end: bigint; delta: bigint }): MovieFacts {
  let boxCount = 0
  const parse = (start: number, end: number): Box[] => {
    const result: Box[] = []
    for (let pos = start; pos < end;) {
      if (++boxCount > 20_000 || pos + 8 > end) unsafe()
      let size = BigInt(data.readUInt32BE(pos)), header = 8
      if (size === 1n) { if (pos + 16 > end) unsafe(); size = data.readBigUInt64BE(pos + 8); header = 16 }
      else if (size === 0n) size = BigInt(end - pos)
      if (size < BigInt(header) || size > BigInt(end - pos)) unsafe()
      const next = pos + Number(size)
      result.push({ type: data.toString('latin1', pos + 4, pos + 8), data: pos + header, end: next })
      pos = next
    }
    return result
  }
  const children = (box: Box, skip = 0) => {
    if (box.data + skip > box.end) unsafe()
    return parse(box.data + skip, box.end)
  }
  const check = (boxes: Box[], allowed: string[], required: string[]) => {
    if (boxes.some(box => !allowed.includes(box.type))) unsafe()
    for (const name of required) if (boxes.filter(box => box.type === name).length !== 1) unsafe()
  }
  const one = (boxes: Box[], type: string) => boxes.find(box => box.type === type)!
  const roots = parse(0, data.length)
  check(roots, ['mvhd', 'trak', 'udta', 'free'], ['mvhd'])
  if (roots.filter(x => x.type === 'udta').length > 1) unsafe()
  const tracks = roots.filter(x => x.type === 'trak')
  if (!tracks.length || tracks.length > 2) unsafe()
  for (const track of tracks) {
    const t = children(track)
    check(t, ['tkhd', 'mdia', 'edts'], ['tkhd', 'mdia'])
    if (t.filter(x => x.type === 'edts').length > 1) unsafe()
    for (const edit of t.filter(x => x.type === 'edts')) {
      const e = children(edit); check(e, ['elst'], ['elst'])
      const b = e[0], len = b.end - b.data
      if (len < 8) unsafe()
      const version = data[b.data], entry = version === 0 ? 12 : version === 1 ? 20 : 0
      if (!entry || data.readUInt32BE(b.data + 4) !== 1 || len !== 8 + entry ||
          data.readInt16BE(b.end - 4) !== 1 || data.readInt16BE(b.end - 2) !== 0) unsafe()
    }
    const mdia = children(one(t, 'mdia'))
    check(mdia, ['mdhd', 'hdlr', 'minf'], ['mdhd', 'hdlr', 'minf'])
    const minf = children(one(mdia, 'minf'))
    check(minf, ['vmhd', 'smhd', 'dinf', 'stbl'], ['dinf', 'stbl'])
    if (minf.filter(x => x.type === 'vmhd' || x.type === 'smhd').length !== 1) unsafe()
    const dinf = children(one(minf, 'dinf')); check(dinf, ['dref'], ['dref'])
    const ref = one(dinf, 'dref')
    if (ref.end - ref.data < 8 || data.readUInt32BE(ref.data + 4) !== 1) unsafe()
    const urls = children(ref, 8)
    if (urls.length !== 1 || urls[0].type !== 'url ' || urls[0].end - urls[0].data !== 4 ||
        data.readUInt32BE(urls[0].data) !== 1) unsafe()
    const stbl = children(one(minf, 'stbl'))
    check(stbl, ['stsd', 'stts', 'ctts', 'stss', 'stsc', 'stsz', 'stco', 'co64', 'sgpd', 'sbgp'], ['stsd', 'stts', 'stsc', 'stsz'])
    if (stbl.filter(x => x.type === 'stco' || x.type === 'co64').length !== 1 ||
        ['ctts', 'stss', 'sgpd', 'sbgp'].some(type => stbl.filter(x => x.type === type).length > 1)) unsafe()
    if (relocation) {
      // Adjust only the structurally identified chunk table, never scan for
      // fourcc strings in arbitrary payload. Every old offset must lie inside
      // the single validated media data box.
      const offsets = stbl.find(x => x.type === 'stco' || x.type === 'co64')!
      const step = offsets.type === 'stco' ? 4 : 8
      const { start, end, delta } = relocation
      if (offsets.end - offsets.data < 8 || data.readUInt32BE(offsets.data) !== 0 ||
        data.readUInt32BE(offsets.data + 4) * step !== offsets.end - offsets.data - 8) unsafe()
      for (let i = offsets.data + 8; i < offsets.end; i += step) {
        const at = step === 4 ? BigInt(data.readUInt32BE(i)) : data.readBigUInt64BE(i)
        if (at < start || at >= end || (step === 4 && at + delta > 0xffffffffn)) unsafe()
        if (step === 4) data.writeUInt32BE(Number(at + delta), i)
        else data.writeBigUInt64BE(at + delta, i)
      }
    }
    for (const group of stbl.filter(x => x.type === 'sgpd' || x.type === 'sbgp')) {
      if (group.end - group.data < 8 || data.toString('ascii', group.data + 4, group.data + 8) !== 'roll') unsafe()
    }
    const stsd = one(stbl, 'stsd')
    if (stsd.end - stsd.data < 8 || data.readUInt32BE(stsd.data + 4) !== 1) unsafe()
    const entries = children(stsd, 8)
    if (entries.length !== 1) unsafe()
    const entry = entries[0]
    let sub: Box[]
    if (entry.type === 'avc1') {
      sub = children(entry, 78); check(sub, ['avcC', 'pasp', 'colr', 'btrt'], ['avcC'])
      for (const color of sub.filter(x => x.type === 'colr')) {
        if (color.end - color.data < 4) unsafe()
        const type = data.toString('ascii', color.data, color.data + 4)
        if ((type === 'nclx' && color.end - color.data !== 11) ||
            (type === 'nclc' && color.end - color.data !== 10) || !['nclx', 'nclc'].includes(type)) unsafe()
      }
    } else if (entry.type === 'mp4a') {
      if (entry.end - entry.data < 28 || data.readUInt16BE(entry.data + 8) !== 0) unsafe()
      sub = children(entry, 28); check(sub, ['esds', 'btrt'], ['esds'])
    } else unsafe()
    if (sub.some(x => sub.filter(y => y.type === x.type).length !== 1)) unsafe()
  }
  const tags: Record<string, string> = Object.create(null)
  const names: Record<string, string> = { '©nam': 'title', '©ART': 'artist', aART: 'album_artist', '©alb': 'album',
    '©day': 'date', '©cmt': 'comment', '©gen': 'genre', '©wrt': 'composer', cprt: 'copyright', desc: 'description',
    ldes: 'synopsis', '©too': 'encoder' }
  for (const udta of roots.filter(x => x.type === 'udta')) {
    const u = children(udta); check(u, ['meta'], ['meta'])
    const m = children(one(u, 'meta'), 4); check(m, ['hdlr', 'ilst'], ['hdlr', 'ilst'])
    for (const item of children(one(m, 'ilst'))) {
      const name = names[item.type]
      if (!name || Object.hasOwn(tags, name)) unsafe()
      const values = children(item)
      if (values.length !== 1 || values[0].type !== 'data' || values[0].end - values[0].data < 8 ||
          data.readUInt32BE(values[0].data) !== 1 || data.readUInt32BE(values[0].data + 4) !== 0) unsafe()
      let text: string
      try { text = new TextDecoder('utf-8', { fatal: true }).decode(data.subarray(values[0].data + 8, values[0].end)) } catch { unsafe() }
      if (text.includes('\0')) unsafe()
      tags[name] = text
    }
  }
  return { tracks: tracks.length, tags }
}
