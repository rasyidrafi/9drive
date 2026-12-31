const ZIP_VERSION = 20
const ZIP_FLAGS = 0x808
const LOCAL_SIGNATURE = 0x04034b50
const CENTRAL_SIGNATURE = 0x02014b50
const DESCRIPTOR_SIGNATURE = 0x08074b50
const END_SIGNATURE = 0x06054b50
const LOCAL_LENGTH = 30
const CENTRAL_LENGTH = 46
const DESCRIPTOR_LENGTH = 16
const END_LENGTH = 22
const MAX_NAME_BYTES = 1024
const MAX_SUFFIX_BYTES = 8
export const MAX_ZIP_VALUE = 0xffffffff
export const MAX_ARCHIVE_BYTES = MAX_ZIP_VALUE
export const ARCHIVE_OVERHEAD_BYTES = 1_048_576

const LOCAL = { signature: 0, version: 4, flags: 6, nameLength: 26 } as const
const CENTRAL = {
  signature: 0,
  madeBy: 4,
  version: 6,
  flags: 8,
  crc: 16,
  compressedSize: 20,
  size: 24,
  nameLength: 28,
  localOffset: 42,
} as const
const DESCRIPTOR = { signature: 0, crc: 4, compressedSize: 8, size: 12 } as const
const END = { signature: 0, diskCount: 8, count: 10, centralSize: 12, centralOffset: 16 } as const

export function maximumArchiveOverhead(count: number): number {
  return (
    END_LENGTH +
    count *
      (LOCAL_LENGTH + CENTRAL_LENGTH + DESCRIPTOR_LENGTH + 2 * (MAX_NAME_BYTES + MAX_SUFFIX_BYTES))
  )
}
export function localHeader(nameLength: number): Buffer {
  const header = Buffer.alloc(LOCAL_LENGTH)
  header.writeUInt32LE(LOCAL_SIGNATURE, LOCAL.signature)
  header.writeUInt16LE(ZIP_VERSION, LOCAL.version)
  header.writeUInt16LE(ZIP_FLAGS, LOCAL.flags)
  header.writeUInt16LE(nameLength, LOCAL.nameLength)
  return header
}
export function dataDescriptor(crc: number, bytes: number): Buffer {
  const header = Buffer.alloc(DESCRIPTOR_LENGTH)
  header.writeUInt32LE(DESCRIPTOR_SIGNATURE, DESCRIPTOR.signature)
  header.writeUInt32LE(crc, DESCRIPTOR.crc)
  header.writeUInt32LE(bytes, DESCRIPTOR.compressedSize)
  header.writeUInt32LE(bytes, DESCRIPTOR.size)
  return header
}
export function centralHeader(entry: {
  crc: number
  bytes: number
  nameLength: number
  localOffset: number
}): Buffer {
  const header = Buffer.alloc(CENTRAL_LENGTH)
  header.writeUInt32LE(CENTRAL_SIGNATURE, CENTRAL.signature)
  header.writeUInt16LE(ZIP_VERSION, CENTRAL.madeBy)
  header.writeUInt16LE(ZIP_VERSION, CENTRAL.version)
  header.writeUInt16LE(ZIP_FLAGS, CENTRAL.flags)
  header.writeUInt32LE(entry.crc, CENTRAL.crc)
  header.writeUInt32LE(entry.bytes, CENTRAL.compressedSize)
  header.writeUInt32LE(entry.bytes, CENTRAL.size)
  header.writeUInt16LE(entry.nameLength, CENTRAL.nameLength)
  header.writeUInt32LE(entry.localOffset, CENTRAL.localOffset)
  return header
}
export function endRecord(entry: {
  count: number
  centralSize: number
  centralOffset: number
}): Buffer {
  const header = Buffer.alloc(END_LENGTH)
  header.writeUInt32LE(END_SIGNATURE, END.signature)
  header.writeUInt16LE(entry.count, END.diskCount)
  header.writeUInt16LE(entry.count, END.count)
  header.writeUInt32LE(entry.centralSize, END.centralSize)
  header.writeUInt32LE(entry.centralOffset, END.centralOffset)
  return header
}
