import { createHash } from 'node:crypto'
import { recoveryDeliveryEnabled, recoveryRestrictionsEnabled } from '../../config/recovery.js'
import { mediaSourceSelect, sourceVersion } from '../media/version.js'
import { recoveryPublication } from '../recovery/publication.js'
import { browserGrants, type BrowserArtifact } from '../s3/browser-artifacts.js'
import { maxFaceBytes, type Cover, type Resolution, type Resolver } from '../thumbnail-replicas/contract.js'
import { localAvailable, readsEnabled } from '../thumbnail-replicas/service.js'
import type { Prisma } from '@prisma/client'
import { cropIdentityKey } from './people-crop-identity.js'
import { digest } from './people-repository.js'
import { loadThumbnailSourcesTx } from './people-thumbnail-access.js'
import { parseBox } from './people-thumbnail.js'
import { transientReceipt } from './people-thumbnail-transient.js'

const cropKeyPattern = /^\.9drive-private\/processing\/[a-f0-9-]{36}\/thumbnail\.webp\/[a-f0-9]{64}$/

const fileSelect = { ...mediaSourceSelect, status: true, deletedAt: true, pendingSha256: true, contentSha256: true,
  connectedAccount: { select: { id: true, userId: true, provider: true, status: true,
    s3StorageConfig: { select: { userId: true, status: true } } } } } as const
type SourceFile = Prisma.FileGetPayload<{ select: typeof fileSelect }>
const presentationFields = { fileId: true, sourceVersion: true, previewRestricted: true, sourceSha256: true,
  status: true, outcome: true, reasonCode: true, artifactKey: true, outputMime: true,
  outputBytes: true, outputDigest: true, coverageSummary: true } as const
type Presentation = Prisma.MediaRecoveryJobGetPayload<{ select: typeof presentationFields }>

function hasActiveAccount(file: SourceFile, userId: string) {
  const account = file.connectedAccount
  return account.id === file.connectedAccountId && account.userId === userId && account.provider === 's3' &&
    account.status === 'connected' && account.s3StorageConfig?.userId === userId && account.s3StorageConfig.status === 'active'
}

function hasActiveFile(file: SourceFile, userId: string) {
  return file.userId === userId && file.provider === 's3' && file.status === 'active' && file.deletedAt === null &&
    file.pendingSha256 === null && hasActiveAccount(file, userId)
}

function isRestricted(file: SourceFile, rows: Presentation[]) {
  return rows.some(row => row.fileId === file.id && row.sourceVersion === sourceVersion(file) &&
    (row.previewRestricted || (row.sourceSha256 !== null && row.sourceSha256 === file.contentSha256)))
}

function publicationPin(file: SourceFile, row: Presentation) {
  const publication = recoveryPublication(row)
  if (publication === undefined || publication.outputMime !== file.mimeType) return undefined
  return `recovery:${publication.artifactKey}:${publication.outputDigest}`
}

function pinForRow(file: SourceFile, row: Presentation) {
  if (row.fileId !== file.id || row.sourceVersion !== sourceVersion(file) || row.status !== 'READY' ||
    row.sourceSha256 === null || row.sourceSha256 !== file.contentSha256 ||
    (row.outcome !== 'REPAIRED' && row.outcome !== 'PARTIAL')) return undefined
  return publicationPin(file, row)
}

function recoveryPinFor(file: SourceFile, rows: Presentation[]) {
  if (file.contentSha256 === null || file.contentSha256 === '' || !recoveryDeliveryEnabled()) return undefined
  for (const row of rows) {
    const pin = pinForRow(file, row)
    if (pin !== undefined) return pin
  }
  return undefined
}

function validReceipt(receipt: BrowserArtifact['receipt']) {
  return cropKeyPattern.test(receipt.key) && /^[a-f0-9]{64}$/.test(receipt.digest) &&
    receipt.key.endsWith(`/${receipt.digest}`) && receipt.bytes > 0 && receipt.bytes <= maxFaceBytes
}

export async function resolvePeopleAccess({ db, scope, targets }: Resolution) {
  const empty = () => targets.map(() => undefined)
  const eligible = targets.map(target => target.kind === 'people' && target.userId === scope.userId && /^[a-f0-9]{64}$/.test(target.id))
  if (!eligible.some(Boolean)) return empty()
  const owner = await db.user.findFirst({ where: { id: scope.userId, status: 'active', role: 'admin',
    ...(scope.sessionId === undefined ? {} : { sessions: { some: { id: scope.sessionId, revokedAt: null, expiresAt: { gt: new Date() } } } }) },
    select: { id: true, sessions: { where: { id: scope.sessionId ?? '', revokedAt: null, expiresAt: { gt: new Date() } }, select: { id: true } } } })
  if (!owner || owner.id !== scope.userId || (scope.sessionId !== undefined && !owner.sessions.some(session => session.id === scope.sessionId))) return empty()
  const requests = targets.map(target => ({ id: target.id, userId: scope.userId, frameIndex: target.frame, ignored: target.ignored ?? false }))
  const sources = await loadThumbnailSourcesTx(db, requests)
  const validSources = sources.flatMap(source => source ? [source] : [])
  const files = await db.file.findMany({ where: { id: { in: validSources.map(source => source.fileId) }, userId: scope.userId,
    provider: 's3', status: 'active', deletedAt: null, pendingSha256: null,
    connectedAccount: { userId: scope.userId, provider: 's3', status: 'connected', s3StorageConfig: { userId: scope.userId, status: 'active' } } },
    select: fileSelect })
  const restricted = recoveryRestrictionsEnabled() && files.length ? await db.mediaRecoveryJob.findMany({ where: {
    userId: scope.userId, OR: files.map(file => ({ fileId: file.id, sourceVersion: sourceVersion(file) })),
    AND: [{ OR: [{ previewRestricted: true }, { status: 'READY', outcome: { in: ['REPAIRED', 'PARTIAL'] } },
      { status: 'UNAVAILABLE', outcome: 'UNAVAILABLE', reasonCode: 'AMBIGUOUS_PRESENTATION' }] }],
  }, select: presentationFields, orderBy: [{ policyVersion: 'desc' }, { completedAt: 'desc' }] }) : []
  return targets.map((target, index) => {
    const source = sources.at(index)
    if (!eligible.at(index) || !source) return undefined
    const file = files.find(row => row.id === source.fileId && row.userId === scope.userId)
    if (!file || !hasActiveFile(file, scope.userId)) return undefined
    const restrictedFile = isRestricted(file, restricted)
    const recoveryPin = restrictedFile ? recoveryPinFor(file, restricted) : undefined
    if (restrictedFile && recoveryPin === undefined) return undefined
    const token = digest(recoveryPin === undefined
      ? [scope.userId, target.id, source, file.connectedAccountId]
      : [scope.userId, target.id, source, file.connectedAccountId, recoveryPin])
    return { source, file, token, ...(recoveryPin === undefined ? {} : { recoveryPin }) }
  })
}

type PublicationRequest = Resolution & { delivery?: { known?: string }[] }

export async function resolvePeoplePublications({ db, scope, targets, delivery }: PublicationRequest) {
  const access = await resolvePeopleAccess({ db, scope, targets })
  if (!access.some(Boolean)) return { covers: targets.map(() => undefined), authorized: targets.map(() => false), access, deliveries: targets.map(() => undefined) }
  const receipts = await db.aiPeopleThumbnail.findMany({ where: { userId: scope.userId, faceId: { in: targets.map(target => target.id) } } })
  const candidates = targets.map((target, index) => {
    const current = access.at(index)
    if (!current) return undefined
    const { source, file } = current
    const identity = cropIdentityKey({ userId: scope.userId, fileId: file.id, sourceVersion: source.sourceVersion,
      digest: source.digest, box: parseBox(source.box),
      ...('recoveryPin' in current ? { recoveryPin: current.recoveryPin } : {}) })
    const row = receipts.find(item => item.userId === scope.userId && item.faceId === target.id && item.profileId === source.profileId)
    const transient = source.transient ? transientReceipt({ userId: scope.userId, faceId: target.id, source, cropKey: identity }) : undefined
    const receipt = source.transient ? transient : row && row.identity === identity && row.proof === digest(source.digest)
      ? { key: row.objectKey, bytes: row.sizeBytes, digest: row.digest, mime: 'image/webp' } : undefined
    if (!receipt || !validReceipt(receipt)) return undefined
    const artifact: BrowserArtifact = { file, cached: true, receipt }
    const revision = createHash('sha256').update(JSON.stringify([scope.userId, target.id, source, file.connectedAccountId, identity, receipt.digest, receipt.bytes])).digest('hex')
    return { target, revision, artifact, task: 'people.thumbnail' } satisfies Cover
  })
  const forms = candidates.map((cover, index) => {
    if (!cover || delivery === undefined) return undefined
    if (readsEnabled('people') && localAvailable(cover)) return 'local' as const
    if (delivery.at(index)?.known === cover.revision) return 'cached' as const
    return 'remote' as const
  })
  const artifacts = candidates.flatMap((cover, index) => {
    if (!cover) return []
    cover.artifact.cached = forms.at(index) !== 'remote'
    return [cover.artifact]
  })
  const grants = await browserGrants(db, artifacts)
  const covers = candidates.map(cover => cover && grants.has(cover.artifact) ? cover : undefined)
  const deliveries = covers.map((cover, index) => {
    if (!cover) return undefined
    const form = forms.at(index)
    const grant = grants.get(cover.artifact)
    if (form === 'local') return { local: true as const }
    if (form === 'cached') return { cached: true as const }
    if (form === 'remote' && grant && 'url' in grant) return grant
    return undefined
  })
  return { covers, authorized: access.map(Boolean), access, deliveries }
}

export const resolvePeopleCovers: Resolver = async input => (await resolvePeoplePublications(input)).covers
