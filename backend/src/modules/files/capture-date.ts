import { animationDelaysMs } from '../media-frames/animation-timing.js'
import type { File } from '@prisma/client'
import exifr from 'exifr'
import { prisma } from '../../config/prisma.js'

// WHY: Only capture-related EXIF tags are requested for gallery ordering. ModifyDate tracks edits/copies.
const PICK = [
  'DateTimeOriginal',
  'CreateDate',
  'OffsetTimeOriginal',
  'OffsetTimeDigitized',
  'SubSecTimeOriginal',
  'SubSecTimeDigitized',
] as const

// WHY: Reject zero stamps and broken camera clocks while allowing 24 hours of clock/timezone skew.
const MIN_YEAR = 1900
const MAX_FUTURE_MS = 86_400_000
const MS_PER_SECOND = 1_000
const MS_PER_MINUTE = 60_000
const MINUTES_PER_HOUR = 60
const SECONDS_PER_MINUTE = 60
const HOURS_PER_DAY = 24
const MONTHS_PER_YEAR = 12
const MAX_OFFSET_HOURS = 14

type Tags = Record<string, unknown>

function tagString(tags: Tags, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value: unknown = Reflect.get(tags, key)
    if (typeof value === 'string' && value.trim() !== '') return value
    if (value instanceof Date) return value.toISOString()
  }
  const nested: unknown = tags.exif
  if (nested !== null && typeof nested === 'object' && !Array.isArray(nested)) {
    return tagString(nested as Tags, ...keys)
  }
  return undefined
}

function cleanTag(raw: string | undefined): string {
  return raw?.trim().replace(/\0.*$/, '').trim() ?? ''
}

function subSecondMs(raw: string | undefined): number {
  const digits = cleanTag(raw)
  if (!/^\d{1,6}$/.test(digits)) return 0
  return Math.round(Number.parseFloat(`0.${digits}`) * MS_PER_SECOND)
}

function minutesEastOfUtc(raw: string | undefined): number | null {
  const match = /^([+-])(\d{2}):(\d{2})$/.exec(cleanTag(raw))
  if (!match) return null
  const hours = Number(match[2])
  const minutes = Number(match[3])
  if (minutes >= MINUTES_PER_HOUR || hours > MAX_OFFSET_HOURS || (hours === MAX_OFFSET_HOURS && minutes !== 0)) return null
  const total = hours * MINUTES_PER_HOUR + minutes
  return match[1] === '-' ? -total : total
}

function wallTimeAsUtcMs(raw: string | undefined): number | null {
  const match = /^(\d{4})[:\-](\d{2})[:\-](\d{2})[ ](\d{2}):(\d{2}):(\d{2})$/
    .exec(cleanTag(raw))
  if (!match) return null
  const [year, month, day, hour, minute, second] = match.slice(1).map(Number)
  if (year < MIN_YEAR || month < 1 || month > MONTHS_PER_YEAR
    || hour >= HOURS_PER_DAY || minute >= MINUTES_PER_HOUR || second >= SECONDS_PER_MINUTE) {
    return null
  }
  const wallMs = Date.UTC(year, month - 1, day, hour, minute, second)
  // WHY: Date.UTC normalizes impossible dates; validate before fractional rounding can carry into the next day.
  return new Date(wallMs).getUTCDate() === day ? wallMs : null
}

type CaptureStamp = { date?: string; offset?: string; subSecond?: string }

function parseExifDateTime({ date, offset, subSecond }: CaptureStamp): Date | null {
  const wallMs = wallTimeAsUtcMs(date)
  if (wallMs === null) return null
  // WHY: An absent or invalid offset means UTC, independent of the server timezone.
  const instant = wallMs + subSecondMs(subSecond) - (minutesEastOfUtc(offset) ?? 0) * MS_PER_MINUTE
  if (instant > Date.now() + MAX_FUTURE_MS) return null
  return new Date(instant)
}

export function captureDateFromTags(tags: Tags | null | undefined): Date | null {
  if (!tags || typeof tags !== 'object') return null
  return parseExifDateTime({
    date: tagString(tags, 'DateTimeOriginal', '36867'),
    offset: tagString(tags, 'OffsetTimeOriginal', '36881'),
    subSecond: tagString(tags, 'SubSecTimeOriginal', '37521'),
  }) ?? parseExifDateTime({
    date: tagString(tags, 'CreateDate', '36868'),
    offset: tagString(tags, 'OffsetTimeDigitized', '36882'),
    subSecond: tagString(tags, 'SubSecTimeDigitized', '37522'),
  })
}

export async function extractCaptureDate(input: Buffer | Uint8Array): Promise<Date | null> {
  try {
    if (input.length === 0) return null
    // WHY: Revived Dates depend on the server timezone and normalize zero stamps into 1899.
    // DESIGN: Non-capture metadata is disabled; neither media nor parsed tags are logged.
    const tags = await exifr.parse(input, {
      pick: [...PICK],
      reviveValues: false,
      translateKeys: true,
      translateValues: false,
      mergeOutput: true,
      gps: false,
      xmp: false,
      iptc: false,
      icc: false,
      jfif: false,
      ihdr: false,
      ifd1: false,
      interop: false,
      makerNote: false,
      userComment: false,
    }) as Tags | undefined
    return captureDateFromTags(tags)
  } catch {
    return null
  }
}

function canIndexCaptureDate(file: Partial<File> | null | undefined): boolean {
  return typeof file?.id === 'string' && file.id !== ''
    && typeof file.userId === 'string' && file.userId !== ''
    && !file.mediaIndexedAt && file.mimeType?.toLowerCase().startsWith('image/') === true
}

function validCreationDate(date: Date): Date | null {
  return date instanceof Date && !Number.isNaN(date.getTime()) ? date : null
}

export async function recordCaptureDate(file: File, input: Buffer): Promise<void> {
  try {
    if (!canIndexCaptureDate(file)) return

    const capturedAt = await extractCaptureDate(input)
    const galleryAt = capturedAt ?? validCreationDate(file.createdAt)

    // WHY: Owner/active guards protect the row; index state and updatedAt prevent stale or repeated writes.
    await prisma.file.updateMany({
      where: {
        id: file.id,
        userId: file.userId,
        status: 'active',
        mediaIndexedAt: null,
        updatedAt: file.updatedAt,
      },
      data: {
        ...(capturedAt ? { capturedAt } : {}),
        ...(galleryAt ? { galleryAt } : {}),
        animationDelaysMs: await animationDelaysMs(file.mimeType, input),
        mediaIndexedAt: new Date(),
        // WHY: Pin Prisma's @updatedAt so metadata enrichment does not invalidate media caches.
        updatedAt: file.updatedAt,
      },
    })
  } catch {
    // DESIGN: Enrichment must not break media delivery or log private data; later requests can retry.
  }
}
