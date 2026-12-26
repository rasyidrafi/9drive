import { lstat, rm } from 'node:fs/promises'
import path from 'node:path'
import { mediaConfig } from '../../config/media.js'
import { maxInputBytes } from './queue.js'
import { current, removeJob, treeBytes } from './worker-fs.js'
import { DIRECT_PREFIX_BYTES, DIRECT_PREFIX_SIZE, jobLimit } from './worker-settings.js'
import type { JobExecutionContext, Rendered, SourceFile } from './worker-types.js'

const DIRECT_MIME = 'video/mp4'

export async function loadCurrentSource(ctx: JobExecutionContext): Promise<SourceFile | undefined> {
  const source = await ctx.run.guarded(ctx.deps.loadFile(ctx.job.fileId))
  if (!current(source, ctx.job)) {
    if (await ctx.owns()) await removeJob(ctx.root, ctx.job)
    return undefined
  }
  return source
}

async function tryDirect(ctx: JobExecutionContext, source: SourceFile): Promise<boolean> {
  const directFromPrefix = ctx.deps.directFromPrefix
  if (directFromPrefix === undefined) return false
  if (
    source.mimeType.toLowerCase() !== DIRECT_MIME ||
    source.sizeBytes <= DIRECT_PREFIX_BYTES ||
    mediaConfig.storyboard
  )
    return false
  const prefix = path.join(ctx.scratch, 'prefix')
  await ctx.run.guarded(
    ctx.deps.stageSource(source, {
      destination: prefix,
      signal: ctx.run.signal,
      prefixBytes: DIRECT_PREFIX_BYTES,
    }),
  )
  const staged = await lstat(prefix)
  if (!staged.isFile() || staged.size !== DIRECT_PREFIX_SIZE)
    throw new Error('staged prefix size mismatch')
  await treeBytes(ctx.scratch, jobLimit(ctx.job.kind))
  const direct = await ctx.run.guarded(
    directFromPrefix(prefix, { total: source.sizeBytes, signal: ctx.run.signal }),
  )
  await rm(prefix)
  return direct
}

async function renderFull(ctx: JobExecutionContext, source: SourceFile): Promise<Rendered> {
  await ctx.run.guarded(
    ctx.deps.stageSource(source, { destination: ctx.input, signal: ctx.run.signal }),
  )
  const staged = await lstat(ctx.input)
  if (
    !staged.isFile() ||
    BigInt(staged.size) !== source.sizeBytes ||
    staged.size > maxInputBytes(ctx.job.kind)
  ) {
    throw new Error('staged source size mismatch')
  }
  await treeBytes(ctx.scratch, jobLimit(ctx.job.kind))
  const renderer = ctx.job.kind === 'image' ? ctx.deps.renderImage : ctx.deps.renderVideo
  return await ctx.run.guarded(
    renderer(ctx.input, { outputDir: ctx.output, signal: ctx.run.signal }),
  )
}

function assertRendered(rendered: Rendered): void {
  const state: string = rendered.state
  if (state !== 'ready' && state !== 'original') throw new Error('invalid renderer result')
}

async function renderOptionalStoryboard(
  ctx: JobExecutionContext,
  rendered: Rendered,
): Promise<void> {
  const renderer = ctx.deps.renderStoryboard
  if (ctx.job.kind !== 'video' || renderer === undefined || !mediaConfig.storyboard) return
  try {
    const storyboard = await ctx.run.guarded(
      renderer(ctx.input, { outputDir: ctx.output, signal: ctx.run.signal }),
    )
    if (storyboard !== undefined && storyboard !== '') rendered.storyboard = storyboard
  } catch (error) {
    // WHY: Storyboards are optional; other validated outputs remain usable.
    if (ctx.run.signal.aborted) throw error
  }
}

export async function renderPrepared(
  ctx: JobExecutionContext,
  source: SourceFile,
): Promise<{ rendered: Rendered; direct: boolean }> {
  const direct = await tryDirect(ctx, source)
  const rendered: Rendered = direct ? { state: 'original' } : await renderFull(ctx, source)
  assertRendered(rendered)
  await renderOptionalStoryboard(ctx, rendered)
  return { rendered, direct }
}
