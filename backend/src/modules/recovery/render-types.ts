import type { Asset } from '../compression/validate.js'
import type { RecoveryCoverage } from './coverage.js'
import type { VerifiedOutputOptions } from './verified-output.js'

type Presentation = { kind: 'NORMAL' | 'REPAIRED'; mime: string } |
  { kind: 'PARTIAL'; mime: 'image/gif'; coverage: RecoveryCoverage } |
  { kind: 'NOT_MEDIA' | 'UNAVAILABLE'; reason: string } | { kind: 'UNCHANGED' }

export type RenderPresentation = (asset: Asset, options: VerifiedOutputOptions & {
  recovery?: { format: string; detectedKind: string; inputDigest: string }
}) => Promise<Presentation>
