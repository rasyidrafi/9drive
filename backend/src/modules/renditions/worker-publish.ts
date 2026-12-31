import { createHash, randomUUID } from 'node:crypto'
import { rename } from 'node:fs/promises'
import path from 'node:path'
import { format } from 'node:util'
import { mediaConfig } from '../../config/media.js'
import { readManifest, syncDirectory, writeJsonAtomic, type Manifest } from './queue.js'
import { flushTree, relativeOutputs, treeBytes } from './worker-fs.js'
import { loadCurrentSource } from './worker-render.js'
import { jobLimit } from './worker-settings.js'
import type { JobExecutionContext, RenderedJob, StagedJob } from './worker-types.js'

// WHY: Cached 'original' decisions still occupy space, even without media outputs.
const MANIFEST_OVERHEAD_BYTES = 4_096

export async function stagePrepared(
  ctx: JobExecutionContext,
  prepared: RenderedJob,
): Promise<StagedJob> {
  const indexBytes = prepared.rendered.playback ? Buffer.byteLength(JSON.stringify(prepared.rendered.playback)) : 0
  const bytes = (await treeBytes(ctx.output, jobLimit(ctx.job.kind))) + MANIFEST_OVERHEAD_BYTES + indexBytes
  await treeBytes(ctx.scratch, jobLimit(ctx.job.kind))
  const outputs = relativeOutputs(ctx.output, prepared.rendered)
  const publishedAt = Date.now()
  const manifest: Manifest = {
    version: ctx.job.version,
    state: Object.keys(outputs).length > 0 ? 'ready' : prepared.rendered.state,
    bytes,
    publishedAt,
    account: createHash('sha256').update(prepared.source.connectedAccountId).digest('hex'),
    queueMs: ctx.job.updatedAt - ctx.job.createdAt,
    renderMs: publishedAt - ctx.job.updatedAt,
    ...outputs,
    ...(prepared.rendered.safeOriginal && { safeOriginal: true }),
  }
  await writeJsonAtomic(path.join(ctx.output, '.manifest.json'), manifest)
  if (!(await readManifest(ctx.output, ctx.job.version)))
    throw new Error('invalid rendered artifacts')
  await flushTree(ctx.output)
  return { ...prepared, manifest, bytes }
}

async function assertWorkerActive(ctx: JobExecutionContext): Promise<void> {
  if (ctx.run.signal.aborted || !(await ctx.owns())) throw new Error('worker stopped')
}

async function moveAsideCorrupt(ctx: JobExecutionContext, artifact: string): Promise<void> {
  try {
    await rename(artifact, path.join(ctx.root, 'trash', `${ctx.job.version}-${randomUUID()}`))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

function logPublished(ctx: JobExecutionContext, staged: StagedJob): void {
  if (!mediaConfig.metrics) return
  const { manifest } = staged
  const summary = {
    kind: ctx.job.kind,
    queueMs: manifest.queueMs,
    renderMs: manifest.renderMs,
    receiptBytes: staged.bytes,
    attempts: ctx.job.attempts,
  }
  process.stdout.write(`${format('[renditions] published', summary)}\n`)
}

async function installArtifact(ctx: JobExecutionContext, staged: StagedJob): Promise<void> {
  const artifact = path.join(ctx.root, 'artifacts', ctx.job.version)
  if (await readManifest(artifact, ctx.job.version)) return
  await assertWorkerActive(ctx)
  // WHY: Replace an incomplete or corrupt cache directory without exposing staging.
  await moveAsideCorrupt(ctx, artifact)
  await assertWorkerActive(ctx)
  await rename(ctx.output, artifact)
  logPublished(ctx, staged)
  await syncDirectory(path.join(ctx.root, 'artifacts'))
}

export async function publishStaged(ctx: JobExecutionContext, staged: StagedJob): Promise<boolean> {
  const source = await loadCurrentSource(ctx)
  if (source === undefined) return false
  staged.source = source
  await assertWorkerActive(ctx)
  await installArtifact(ctx, staged)
  return true
}
