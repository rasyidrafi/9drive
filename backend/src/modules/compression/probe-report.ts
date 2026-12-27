import { StringDecoder } from 'node:string_decoder'
import { unsafe } from './validate-io.js'

// WHY: Stream nested packets_and_frames JSON before the headers instead of buffering hours of frames.
const maxHeaderChars = 1_048_576
const maxRecordChars = 65_536
const opening = /^\s*\{\s*"packets_and_frames"\s*:\s*\[/

export function probeReport(accept: (value: unknown) => void) {
  const decoder = new StringDecoder('utf8')
  let header = '', partial = '', depth = 0, quoted = false, escaped = false
  let opened = false, closed = false, separator = false

  function endObject() {
    const value: unknown = JSON.parse(partial)
    accept(value)
    partial = ''
    separator = true
  }

  function character(char: string) {
    if (escaped) { escaped = false; return }
    if (quoted && char === '\\') { escaped = true; return }
    if (char === '"') { quoted = !quoted; return }
    if (quoted) return
    if (char === '{') depth++
    if (char === '}') depth--
  }

  function boundary(char: string) {
    if (char.trim() === '') return
    if (separator && char === ']') { closed = true; return }
    if (separator && char === ',') { separator = false; return }
    if (separator || char !== '{') unsafe()
    depth = 1
    partial = '{'
  }

  function records(text: string) {
    let start = 0
    for (let index = 0; index < text.length; index++) {
      if (!depth) {
        boundary(text.charAt(index))
        start = index + 1
        if (closed) { header += text.slice(index); return }
      } else {
        character(text.charAt(index))
        if (depth === 0) { partial += text.slice(start, index + 1); endObject() }
      }
    }
    if (depth) partial += text.slice(start)
    if (partial.length > maxRecordChars) unsafe()
  }

  function consume(chunk: Buffer) {
    const text = decoder.write(chunk)
    if (opened && !closed) return records(text)
    header += text
    if (header.length > maxHeaderChars) unsafe()
    if (closed) return
    const match = opening.exec(header)
    if (!match) return
    opened = true
    const rest = header.slice(match[0].length)
    header = match[0]
    records(rest)
  }

  function finish(): string {
    if (!closed || partial || depth) unsafe()
    return header + decoder.end()
  }
  return { consume, finish }
}
