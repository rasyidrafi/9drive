const iend = Buffer.from('0000000049454e44ae426082', 'hex')
const eoi = Buffer.from('ffd9', 'hex')

export function appendRasterTerminal(bytes: Buffer, mime: string): Buffer | null {
  const terminal = mime === 'image/png' ? iend : mime === 'image/jpeg' ? eoi : null
  return terminal === null ? null : Buffer.concat([bytes, terminal])
}

export { iend, eoi }
