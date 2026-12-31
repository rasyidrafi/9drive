import { GetObjectCommand, HeadObjectCommand } from '@aws-sdk/client-s3'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'
import type { Prisma, S3StorageConfig } from '@prisma/client'
import { signingWindow, validateArtifact, type ArtifactSource } from './direct-artifact.js'
import { signedStorageUrl, verifiedEtagSchema } from './direct-requirements.js'
import { acquireS3Client } from './s3-pool.js'

export type BrowserArtifact = {
  file: ArtifactSource
  receipt: { key: string; bytes: number; digest: string; mime: string }
  cached: boolean
}
type Pin = { version?: string; ifMatch?: string; verifiedModifiedMs?: number }
export type BrowserGrant = { url: string; ifMatch?: string } | { cached: true }
type WorkerGrant = { url: string; ifMatch?: string; verifiedModifiedMs?: number } | { cached: true }
type Reader = Pick<Prisma.TransactionClient, 'privateArtifact' | 's3StorageConfig'>
type Proof = Prisma.PrivateArtifactGetPayload<{ select: typeof proofFields }>
const secondMs = 1000
const proofFields = { userId: true, accountId: true, fileId: true, objectKey: true, bytes: true, digest: true,
  verifiedVersion: true, verifiedEtag: true, verifiedModifiedAt: true, verifyAfter: true, deleteAfter: true } as const

function matchesReceipt({ file, receipt }: BrowserArtifact, proof: Proof) {
  return proof.fileId === file.id && proof.userId === file.userId &&
    proof.accountId === file.connectedAccountId && proof.objectKey === receipt.key &&
    proof.digest === receipt.digest && proof.bytes === BigInt(receipt.bytes)
}

function verifiedTime(date: Date | null) {
  const ms = date?.getTime()
  return ms !== undefined && ms > 0 && ms % secondMs === 0 ? ms : undefined
}

function verifiedPin(item: BrowserArtifact, proof?: Proof): Pin | undefined {
  if (!proof || !matchesReceipt(item, proof)) return
  if (proof.deleteAfter !== null || proof.verifyAfter !== null || !verifiedEtagSchema.safeParse(proof.verifiedEtag).success ||
      proof.verifiedEtag === null) return
  // WHY: S3's literal "null" version can be replaced. Bind such GETs to the strong ETag instead.
  const version = proof.verifiedVersion
  if (version !== null && version !== '' && version !== 'null') return { version }
  return { ifMatch: proof.verifiedEtag, verifiedModifiedMs: verifiedTime(proof.verifiedModifiedAt) }
}

type StorageClient = ReturnType<typeof acquireS3Client>['client']

// WHY: Some gateways stop returning ETags after proof verification, so the proof pin 412s forever; a HEAD matching the receipt length rebinds to the exact modification time while the worker still verifies length and SHA-256, and a failed HEAD keeps the proof pin so temporary errors retry instead of rebinding blind.
async function reboundPin({ client, bucket, receipt, pin }: {
  client: StorageClient; bucket: string; receipt: BrowserArtifact['receipt']; pin: Pin
}): Promise<Pin> {
  if (pin.ifMatch === undefined) return pin
  try {
    const head = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: receipt.key }))
    if (head.ETag === pin.ifMatch) return pin
    if (head.ContentLength === receipt.bytes && head.LastModified !== undefined) return { verifiedModifiedMs: head.LastModified.getTime() }
    throw new Error('Stale storage pin')
  } catch (error) {
    if (error instanceof Error && error.message === 'Stale storage pin') throw error
    return pin
  }
}

function assertSigned(url: URL, bound: Pin) {
  if (bound.ifMatch !== undefined && !url.searchParams.get('X-Amz-SignedHeaders')?.split(';').includes('if-match')) {
    throw new Error('Missing storage condition')
  }
  if (bound.version !== undefined && url.searchParams.get('versionId') !== bound.version) throw new Error('Missing storage version')
}

async function grant(config: S3StorageConfig, { item, pin, worker }: { item: BrowserArtifact; pin: Pin; worker: boolean }): Promise<WorkerGrant> {
  const { file, receipt } = item
  validateArtifact(file, receipt)
  const store = acquireS3Client(config)
  try {
    const bound = worker ? await reboundPin({ client: store.client, bucket: config.bucket, receipt, pin }) : pin
    // WHY: Gateways may lose the stored content type (serving octet-stream for extensionless keys), so the response type always comes from the receipt; the worker rejects any other mime.
    const command = new GetObjectCommand({ Bucket: config.bucket, Key: receipt.key, VersionId: bound.version,
      IfMatch: bound.ifMatch, ResponseContentType: receipt.mime,
      ResponseCacheControl: worker ? undefined : 'private, no-store' })
    const url = signedStorageUrl(await getSignedUrl(store.client, command, {
      ...signingWindow(undefined), signableHeaders: new Set(['if-match']),
    }))
    assertSigned(url, bound)
    return { url: url.href, ifMatch: bound.ifMatch, ...(worker && bound.verifiedModifiedMs !== undefined ?
      { verifiedModifiedMs: bound.verifiedModifiedMs } : {}) }
  } finally { store.release() }
}

// WHY: Only browser clients that verify the returned length and SHA-256 may use these grants.
// WHY: Missing proofs and storage errors use the individual delivery path with HEAD and repair.
export async function browserGrants(db: Reader, items: BrowserArtifact[]): Promise<Map<BrowserArtifact, BrowserGrant>> {
  return await grantsFor(db, { items, worker: false })
}

export async function workerGrants(db: Reader, items: BrowserArtifact[]) {
  return await grantsFor(db, { items, worker: true })
}

async function grantsFor(db: Reader, { items, worker }: { items: BrowserArtifact[]; worker: boolean }) {
  const grants = new Map<BrowserArtifact, WorkerGrant>()
  if (items.length === 0) return grants
  const proofs = await db.privateArtifact.findMany({
    where: { OR: items.map(({ file, receipt }) => ({ accountId: file.connectedAccountId, objectKey: receipt.key,
      userId: file.userId, fileId: file.id })), deleteAfter: null, verifyAfter: null }, select: proofFields,
  })
  // WHY: Ownership and active storage were already joined in the same authorization
  // WHY: snapshot. Only cold objects require loading the encrypted signing configuration.
  const cold = items.flatMap(item => {
    const proof = proofs.find(row => row.accountId === item.file.connectedAccountId && row.objectKey === item.receipt.key)
    const pin = verifiedPin(item, proof)
    if (!pin) return []
    if (!item.cached) return [{ item, pin }]
    validateArtifact(item.file, item.receipt)
    grants.set(item, { cached: true })
    return []
  })
  if (!cold.length) return grants
  const sources = new Map(cold.map(({ item }) => [item.file.connectedAccountId, item]))
  const accounts = await db.s3StorageConfig.findMany({
    where: { OR: [...sources.values()].map(({ file }) => ({ connectedAccountId: file.connectedAccountId, userId: file.userId,
      connectedAccount: { userId: file.userId, provider: 's3', status: 'connected' } })), status: 'active' },
  })
  await Promise.all(cold.map(async ({ item, pin }) => {
    const account = accounts.find(row => row.connectedAccountId === item.file.connectedAccountId && row.userId === item.file.userId)
    if (!account) return
    const signed = await grant(account, { item, pin, worker }).catch(() => undefined)
    if (signed) grants.set(item, signed)
  }))
  return grants
}
