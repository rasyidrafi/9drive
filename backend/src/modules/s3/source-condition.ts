import { DirectStorageUnsupported, requireStorageEtag } from './direct-requirements.js'

const second = 1000
const maxEtagLength = 1024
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

function verifiedDatedTime(verified: Generation) {
  const time = verified.modifiedAt?.getTime()
  return time !== undefined && time > 0 && time % second === 0 ? time : undefined
}

function sameDatedGeneration(observed: Generation, verified: Generation) {
  const time = verifiedDatedTime(verified)
  return observed.etag === '""' && time !== undefined && observed.modifiedAt?.getTime() === time
}

// WHY: Date-based reads apply only after strong verification of this exact output.
// WHY: Never use a missing validator to publish, replace, or delete an object.
export function sameReadGeneration(observed: Generation, verified: Generation) {
  if (verified.version !== observed.version) return false
  /* WHY: A generation confirmed through its dated proof (digest-bound at
   * write verification) stays readable only as that same dated generation. */
  if (verified.etag === '""') {
    if (observed.etag === '""') return sameDatedGeneration(observed, verified)
    /* WHY: Gateways that synthesize a strong ETag from size+modtime return a
     * strong value for this same dated generation. Equal modtime is the same
     * acceptance the blank-validator path always used; callers additionally
     * fence size/digest where their generation model requires it. */
    const time = verifiedDatedTime(verified)
    return time !== undefined && observed.modifiedAt?.getTime() === time
  }
  if (!isStrongEtagValue(verified.etag)) return false
  if (observed.etag !== '""') return observed.etag === verified.etag
  const time = verifiedDatedTime(verified)
  return time !== undefined && observed.modifiedAt?.getTime() === time
}

/* WHY: Gateways can lose a strong ETag after publication (Filen reports "").
 * One stored validator may therefore be strong while another is the dated pin
 * for the same generation; equality alone would split one object in two. */
export function isStrongEtagValue(value: unknown): value is string {
  return typeof value === 'string' && value.length <= maxEtagLength && /^"[^"\x00-\x1f\x7f]+"$/.test(value)
}

export function datedPinParts(pin: string): { modifiedMs: number; digest: string } | null {
  const match = timePin.exec(pin)
  return match ? { modifiedMs: Number(match[1]), digest: match[2] } : null
}

/* WHY: The digest binds a dated pin to its bytes; the pin timestamp is only
 * an observation made when it was stored and can be corrected later (see
 * publication refresh) without changing the generation. Live-date binding
 * stays with sameOutputPin, which compares a pin against a fresh HEAD. */
function sameDatedDigest({ first, second, digest }: { first: string; second: string; digest?: string | null }) {
  return first === second && (digest == null || first === digest)
}

function datedMatchesStrong({ dated, strong, digest }: {
  dated: { modifiedMs: number; digest: string }; strong: string; digest?: string | null
}) {
  return isStrongEtagValue(strong) && digest != null && dated.modifiedMs > 0 && dated.digest === digest
}

export function sameValidatorGeneration({ first, second, digest }: {
  first: string; second: string; digest?: string | null
}): boolean {
  const firstDated = datedPinParts(first)
  const secondDated = datedPinParts(second)
  if (firstDated && secondDated) return sameDatedDigest({ first: firstDated.digest, second: secondDated.digest, digest })
  if (firstDated || secondDated) {
    const dated = firstDated ?? secondDated
    return dated !== null && datedMatchesStrong({ dated, strong: firstDated ? second : first, digest })
  }
  return isStrongEtagValue(first) && first === second
}

export function sourceCondition(pin: string, expectedDigest?: string | null) {
  const match = timePin.exec(pin)
  if (!match) {
    const etag = requireStorageEtag(pin)
    const sha256 = typeof expectedDigest === 'string' && /^[0-9a-f]{64}$/.test(expectedDigest) ? expectedDigest : undefined
    return { command: { IfMatch: etag }, header: 'if-match', ticket: { etag, ...(sha256 !== undefined ? { sha256 } : {}) } }
  }
  const date = new Date(Number(match[1]))
  if (!Number.isFinite(date.getTime()) || date.getTime() <= 0 || date.getTime() % second !== 0) throw new DirectStorageUnsupported()
  const digest = match[2]
  return { command: { IfUnmodifiedSince: date }, header: 'if-unmodified-since',
    ticket: { lastModified: date.toUTCString(), ...(digest !== 'verify' && { sha256: digest }) } }
}
