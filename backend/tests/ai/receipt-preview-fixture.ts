import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { FileWithAccount } from '../../src/modules/ai/still-preview-source.js'
import type { PreviewDispatch } from '../../src/modules/ai/still-preview-remote.js'
import { processingObjectKey } from '../../src/modules/workers/processing-object.js'

export const JOB_ID = '11111111-1111-4111-8111-111111111111'
export const DIGEST = 'a'.repeat(64)
export const signal = () => new AbortController().signal
export function file(overrides: Partial<FileWithAccount> = {}): FileWithAccount {
  return { id: 'file', userId: 'owner', connectedAccountId: 'account', provider: 's3',
    providerFileId: 'original', mimeType: 'image/png', sizeBytes: 100n, checksum: null,
    compressedVersion: null, status: 'active', deletedAt: null,
    thumbnailOverrideVersion: null, thumbnailOverrideSource: null, updatedAt: new Date(),
    connectedAccount: { id: 'account', userId: 'owner', status: 'connected' }, ...overrides } as FileWithAccount
}
export type ReceiptOptions = {
  timestamps?: number[]; adaptiveFace?: boolean; result?: Record<string, unknown>;
  receipt?: (index: number, receipt: Record<string, unknown>) => Record<string, unknown>;
  inspect?: (options: Parameters<PreviewDispatch>[0]) => Promise<void> | void;
}
export function receiptDispatch(config: ReceiptOptions = {}): PreviewDispatch {
  return async options => {
    await config.inspect?.(options)
    const directory = await mkdtemp(path.join(tmpdir(), 'ai-receipts-'))
    try {
      const timestamps = config.timestamps ?? [0]
      for (const [index] of timestamps.entries()) {
        const name = `frame-${index}.webp`
        const receipt = { key: processingObjectKey({ jobId: JOB_ID, name, digest: DIGEST }),
          bytes: 42, digest: DIGEST, mime: 'image/webp' }
        await writeFile(path.join(directory, name), JSON.stringify(config.receipt?.(index, receipt) ?? receipt))
      }
      if (!options.readReceipts) throw new Error('missing receipt callback')
      return await options.readReceipts({ directory, jobId: JOB_ID, result: config.result ?? {
        frames: timestamps.map((timestampMs, index) => ({ file: `frame-${index}.webp`, timestampMs })),
        ...(config.adaptiveFace ? { adaptiveFace: true, reachableDisplays: timestamps.length } : {}),
      } })
    } finally { await rm(directory, { recursive: true, force: true }) }
  }
}
