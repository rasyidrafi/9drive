import type { File } from '@prisma/client'
import exifr from 'exifr'
import { prisma } from '../../config/prisma.js'

/**
 * Record the EXIF capture date of an image for gallery ordering.
 *
 * Privacy: only the capture-date tags below are ever requested from the
 * parser. GPS, XMP, IPTC, ICC, maker notes and every other segment are
 * disabled, and nothing parsed (or the input itself) is logged.
 *
 * Failure policy: this is a best-effort enrichment step ran after a thumbnail
 * has already decoded, so every failure — malformed metadata, an unsupported
 * container, a lost optimistic-concurrency race, a database error — is
 * swallowed. `recordCaptureDate` never throws.
 */

// Only these EXIF tags are read. IFD0 ModifyDate (306) is deliberately not a
// candidate: it tracks the last modification/copy, not the capture moment.
const PICK = [
  'DateTimeOriginal',
  'CreateDate',
  'OffsetTimeOriginal',
  'OffsetTimeDigitized',
  'SubSecTimeOriginal',
  'SubSecTimeDigitized',
] as const

// Plausibility bounds for a camera-written date. Zero stamps
// (0000:00:00 00:00:00) and other sentinels fall below the lower bound;
// stamps far in the future come from broken camera clocks. A 24h allowance
// absorbs real clock/timezone skew without admitting nonsense years.
const MIN_YEAR = 1900
const MAX_FUTURE_MS = 24 * 60 * 60 * 1000

type Tags = Record<string, unknown>

function tagString(tags: Tags, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = tags[key]
    if (typeof value === 'string' && value.trim() !== '') return value
    // Accepted for robustness if the parser ever hands back a revived Date
    // or a numeric key; the parse options below ask for raw strings.
    if (value instanceof Date) return value.toISOString()
  }
  const nested = tags.exif
  if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
    return tagString(nested as Tags, ...keys)
  }
  return undefined
}

function subSecondMs(raw: string | undefined): number {
  if (!raw) return 0
  const digits = raw.trim().replace(/\0.*$/, '').trim()
  if (!/^\d{1,6}$/.test(digits)) return 0
  return Math.round(Number.parseFloat(`0.${digits}`) * 1000)
}

/** Minutes east of UTC for an EXIF `+HH:MM` / `-HH:MM` offset, or null. */
function offsetMinutes(raw: string | undefined): number | null {
  if (!raw) return null
  const match = /^([+-])(\d{2}):(\d{2})$/.exec(raw.trim().replace(/\0.*$/, '').trim())
  if (!match) return null
  const hours = Number(match[2])
  const minutes = Number(match[3])
  if (minutes > 59 || hours > 14 || (hours === 14 && minutes !== 0)) return null
  const total = hours * 60 + minutes
  return match[1] === '-' ? -total : total
}

/**
 * Parse one EXIF `YYYY:MM:DD HH:MM:SS` stamp plus its offset/sub-second
 * companions into a UTC instant, or null when the stamp is not a real,
 * plausible calendar date. Without a usable offset the wall-clock time is
 * read as UTC (deterministic, independent of the server timezone); the
 * sub-second tag, when present, is honoured either way.
 */
function parseExifDateTime(
  raw: string | undefined,
  offsetRaw: string | undefined,
  subSecRaw: string | undefined,
): Date | null {
  if (!raw) return null
  const match = /^(\d{4})[:\-](\d{2})[:\-](\d{2})[ ](\d{2}):(\d{2}):(\d{2})$/
    .exec(raw.trim().replace(/\0.*$/, '').trim())
  if (!match) return null
  const [year, month, day, hour, minute, second] = match.slice(1).map(Number)
  if (year < MIN_YEAR || month < 1 || month > 12 || day < 1 || day > 31
    || hour > 23 || minute > 59 || second > 59) {
    return null
  }
  const subMs = subSecondMs(subSecRaw)
  const wallAsUtc = Date.UTC(year, month - 1, day, hour, minute, second, subMs)
  if (!Number.isFinite(wallAsUtc)) return null
  // Round-trip check rejects overflow dates such as Feb 30, which Date.UTC
  // would otherwise roll silently into March. Sub-seconds may carry a
  // millisecond into the next second, so compare at second precision.
  const check = new Date(wallAsUtc - (subMs >= 1000 ? 1000 : 0))
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1
    || check.getUTCDate() !== day || check.getUTCHours() !== hour
    || check.getUTCMinutes() !== minute
    || (subMs < 1000 && check.getUTCSeconds() !== second)) {
    return null
  }
  const offset = offsetMinutes(offsetRaw)
  const instant = offset === null ? wallAsUtc : wallAsUtc - offset * 60_000
  if (!Number.isFinite(instant) || instant > Date.now() + MAX_FUTURE_MS) return null
  return new Date(instant)
}

/** The capture instant from parsed EXIF tags: original first, then digitized. */
export function captureDateFromTags(tags: Tags | null | undefined): Date | null {
  if (!tags || typeof tags !== 'object') return null
  return parseExifDateTime(
    tagString(tags, 'DateTimeOriginal', '36867'),
    tagString(tags, 'OffsetTimeOriginal', '36881'),
    tagString(tags, 'SubSecTimeOriginal', '37521'),
  ) ?? parseExifDateTime(
    tagString(tags, 'CreateDate', '36868'),
    tagString(tags, 'OffsetTimeDigitized', '36882'),
    tagString(tags, 'SubSecTimeDigitized', '37522'),
  )
}

/**
 * Extract a validated capture date from raw image bytes, or null when the
 * bytes carry no usable EXIF capture stamp. Raw strings are requested
 * (`reviveValues: false`) because the parser's revived Dates are built in
 * the server timezone and turn zero stamps into bogus 1899 dates; offsets
 * are applied explicitly here instead.
 */
export async function extractCaptureDate(input: Buffer | Uint8Array): Promise<Date | null> {
  if (!input || input.length === 0) return null
  try {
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

/**
 * Persist the capture date (and derived gallery sort key) for `file` from
 * its decoded image bytes. Called by the thumbnail path after decode.
 *
 * The write is owner-scoped, active-only, and runs at most once: the
 * `mediaIndexedAt: null` + `updatedAt` guard makes it optimistically fail
 * (writing nothing) when another worker indexed first or the row changed
 * since the caller read it — the next thumbnail request re-reads the row
 * and retries. `galleryAt` becomes the capture instant when a valid one was
 * found and otherwise stays at the row's creation time. `updatedAt` is
 * rewritten with its previous value so this metadata-only write never
 * busts the thumbnail cache, whose key includes `updatedAt`.
 *
 * Never throws and never logs.
 */
export async function recordCaptureDate(file: File, input: Buffer): Promise<void> {
  try {
    if (!file?.id || !file.userId) return
    if (file.mediaIndexedAt) return
    if (!file.mimeType?.toLowerCase().startsWith('image/')) return

    const capturedAt = await extractCaptureDate(input).catch(() => null)
    const createdAt = file.createdAt instanceof Date && !Number.isNaN(file.createdAt.getTime())
      ? file.createdAt
      : null
    const galleryAt = capturedAt ?? createdAt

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
        mediaIndexedAt: new Date(),
        // Preserve the cache-freshness key: Prisma would otherwise bump
        // @updatedAt and invalidate the thumbnail just produced.
        updatedAt: file.updatedAt,
      },
    })
  } catch {
    // Best-effort enrichment: a later request retries while unindexed.
  }
}
