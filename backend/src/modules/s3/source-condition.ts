import { DirectStorageUnsupported, requireStorageEtag } from './direct-requirements.js'

const second = 1000
const timePin = /^modified:(\d{1,15}):([0-9a-f]{64}|verify)$/

// WHY: Some gateways return "" for older objects. Bind the read to Last-Modified and
// WHY: the verified digest. Only the verification worker may establish the first digest.
export function sourcePin(info: { etag?: string; modifiedMs?: number }, proof: { digest?: string | null; verifying?: boolean }): string {
  if (info.etag !== '""') return requireStorageEtag(info.etag)
  const { modifiedMs } = info
  const digest = proof.verifying ? 'verify' : proof.digest
  if (modifiedMs === undefined || !Number.isSafeInteger(modifiedMs) || modifiedMs <= 0 || modifiedMs % second !== 0 ||
    digest == null || (!proof.verifying && !/^[a-f0-9]{64}$/.test(digest))) throw new DirectStorageUnsupported()
  return `modified:${modifiedMs}:${digest}`
}

type Generation = { etag: string | null; version: string | null; modifiedAt?: Date | null }

// WHY: Date-based reads apply only after strong verification of this exact output.
// WHY: Never use a missing validator to publish, replace, or delete an object.
export function sameReadGeneration(observed: Generation, verified: Generation) {
  if (verified.version !== observed.version || !/^"[^"\x00-\x1f\x7f]+"$/.test(verified.etag ?? '')) return false
  if (observed.etag !== '""') return observed.etag === verified.etag
  const time = verified.modifiedAt?.getTime()
  return time !== undefined && time > 0 && time % second === 0 && observed.modifiedAt?.getTime() === time
}

export function sourceCondition(pin: string) {
  const match = timePin.exec(pin)
  if (!match) {
    const etag = requireStorageEtag(pin)
    return { command: { IfMatch: etag }, header: 'if-match', ticket: { etag } }
  }
  const date = new Date(Number(match[1]))
  if (!Number.isFinite(date.getTime()) || date.getTime() <= 0 || date.getTime() % second !== 0) throw new DirectStorageUnsupported()
  const digest = match[2]
  return { command: { IfUnmodifiedSince: date }, header: 'if-unmodified-since',
    ticket: { lastModified: date.toUTCString(), ...(digest !== 'verify' && { sha256: digest }) } }
}
