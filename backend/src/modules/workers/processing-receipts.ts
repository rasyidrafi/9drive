import { randomUUID } from 'node:crypto'
import { lstat, open, opendir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import type { VideoOutputLimits } from '../renditions/video-output-budget.js'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'

const PRIVATE_FILE_MODE = 0o600
const MAX_METADATA_BYTES = 4096
const MAX_RECEIPT_KEY_LENGTH = 512
const MAX_RECEIPT_MIME_LENGTH = 100
const TOTALS_FILE = '.output-totals.json'
const PENDING_FILE = '.output-pending.json'
export const OUTPUT_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,190}$/

const receiptSchema = z.strictObject({
  key: z.string().max(MAX_RECEIPT_KEY_LENGTH), bytes: z.number().int().nonnegative().safe(),
  digest: z.string().regex(/^[a-f0-9]{64}$/), mime: z.string().max(MAX_RECEIPT_MIME_LENGTH),
})
const totalsSchema = z.strictObject({ bytes: z.number().int().nonnegative().safe(), files: z.number().int().nonnegative().safe() })
const pendingSchema = z.strictObject({ name: z.string().regex(OUTPUT_NAME_PATTERN), receipt: receiptSchema, totals: totalsSchema })
type Receipt = z.infer<typeof receiptSchema>
type Totals = z.infer<typeof totalsSchema>
type Pending = z.infer<typeof pendingSchema>
type Workspace = { workspaceDir: string; outputDir: string }

function outputLimit(): never {
  throw new HttpError(HTTP.CONTENT_TOO_LARGE, 'PROCESSING_OUTPUT_LIMIT', 'Output limit exceeded.')
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT'
}

async function readMetadata<T>(path: string, schema: z.ZodType<T>): Promise<T | null> {
  const info = await lstat(path).catch((error: unknown) => {
    if (!isMissing(error)) throw error
    return null
  })
  if (info === null) return null
  if (!info.isFile() || info.size > MAX_METADATA_BYTES) outputLimit()
  const raw = await readFile(path, 'utf8')
  let value: unknown
  try { value = JSON.parse(raw) } catch { outputLimit() }
  const parsed = schema.safeParse(value)
  if (!parsed.success) outputLimit()
  return parsed.data
}

async function syncDirectory(path: string): Promise<void> {
  const handle = await open(path, 'r')
  try { await handle.sync() } finally { await handle.close() }
}

async function writeMetadata({ tempDir, path, value, durable }: {
  tempDir: string; path: string; value: object; durable: boolean
}): Promise<void> {
  const temporary = join(tempDir, `.${randomUUID()}.tmp`)
  try {
    const encoded = JSON.stringify(value)
    if (durable) {
      const handle = await open(temporary, 'wx', PRIVATE_FILE_MODE)
      try {
        await handle.writeFile(encoded)
        await handle.sync()
      } finally { await handle.close() }
    } else {
      await writeFile(temporary, encoded, { flag: 'wx', mode: PRIVATE_FILE_MODE })
    }
    await rename(temporary, path)
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined)
    throw error
  }
  if (durable) await syncDirectory(dirname(path))
}

// WHY: Under the workspace lock, replay the intent if an acknowledgement stopped between receipt and totals writes.
async function applyPending({ workspaceDir, outputDir }: Workspace, pending: Pending): Promise<void> {
  await writeMetadata({ tempDir: workspaceDir, path: join(outputDir, pending.name), value: pending.receipt, durable: true })
  await writeMetadata({ tempDir: workspaceDir, path: join(workspaceDir, TOTALS_FILE), value: pending.totals, durable: true })
  await rm(join(workspaceDir, PENDING_FILE))
}

export async function recoverOutputReceipts(workspace: Workspace): Promise<void> {
  const pending = await readMetadata(join(workspace.workspaceDir, PENDING_FILE), pendingSchema)
  if (pending === null) return
  await syncDirectory(workspace.workspaceDir)
  await applyPending(workspace, pending)
}

async function scanTotals(outputDir: string, maxFiles: number): Promise<Totals> {
  let bytes = 0, files = 0
  for await (const entry of await opendir(outputDir)) {
    if (++files > maxFiles || !entry.isFile() || !OUTPUT_NAME_PATTERN.test(entry.name)) outputLimit()
    const receipt = await readMetadata(join(outputDir, entry.name), receiptSchema)
    if (!receipt) outputLimit()
    bytes += receipt.bytes
    if (!Number.isSafeInteger(bytes)) outputLimit()
  }
  return { bytes, files }
}

async function outputTotals(workspace: Workspace, { maxFiles, indexed }: { maxFiles: number; indexed: boolean }): Promise<Totals> {
  if (!indexed) return await scanTotals(workspace.outputDir, maxFiles)
  await recoverOutputReceipts(workspace)
  const path = join(workspace.workspaceDir, TOTALS_FILE)
  const stored = await readMetadata(path, totalsSchema)
  if (stored !== null) return stored
  const totals = await scanTotals(workspace.outputDir, maxFiles)
  await writeMetadata({ tempDir: workspace.workspaceDir, path, value: totals, durable: true })
  return totals
}

function nextTotals({ previous, target, receipt, limits }: {
  previous: Totals; target: Receipt | null; receipt: Receipt; limits: VideoOutputLimits
}): Totals {
  const totals = {
    bytes: previous.bytes - (target?.bytes ?? 0) + receipt.bytes,
    files: previous.files + (target === null ? 1 : 0),
  }
  if ((target !== null && (previous.files === 0 || target.bytes > previous.bytes)) ||
      totals.bytes > limits.totalBytes || totals.files > limits.files) outputLimit()
  return totals
}

function sameReceipt(target: Receipt | null, receipt: Receipt): boolean {
  return target !== null && target.key === receipt.key && target.bytes === receipt.bytes &&
    target.digest === receipt.digest && target.mime === receipt.mime
}

export async function prepareReceipt(workspace: Workspace, { name, receipt, limits, indexed }: {
  name: string; receipt: Receipt; limits: VideoOutputLimits; indexed: boolean
}): Promise<() => Promise<void>> {
  if (!OUTPUT_NAME_PATTERN.test(name) || receipt.bytes > limits.fileBytes) outputLimit()
  const previous = await outputTotals(workspace, { maxFiles: limits.files, indexed })
  const path = join(workspace.outputDir, name)
  const target = await readMetadata(path, receiptSchema)
  const totals = nextTotals({ previous, target, receipt, limits })
  const tempDir = workspace.workspaceDir
  return async () => {
    if (sameReceipt(target, receipt)) return
    if (!indexed) {
      await writeMetadata({ tempDir, path, value: receipt, durable: false })
      return
    }
    const pending = { name, receipt, totals }
    await writeMetadata({ tempDir, path: join(tempDir, PENDING_FILE), value: pending, durable: true })
    await applyPending(workspace, pending)
  }
}
