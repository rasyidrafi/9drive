import { VIDEO_PLAYBACK_POLICY } from '../media/video-rate.js'
import { sourceVersion } from '../media/version.js'
import { isPreviewPending } from '../verification/restrictions.js'
import { mediaConfig } from '../../config/media.js'
import { renderRemoteImage, renderRemoteVideo } from './remote-render.js'
import { current, removeJob } from './worker-fs.js'
import { jobLimit } from './worker-settings.js'
import { hasForegroundMarker } from './worker-schedule.js'
import type { JobExecutionContext, Rendered, SourceFile } from './worker-types.js'

const FOREGROUND_VIDEO_PRIORITY = 4
const FOREGROUND_IMAGE_PRIORITY = 3

export async function loadCurrentSource(ctx: JobExecutionContext): Promise<SourceFile | undefined> {
  const source = await ctx.run.guarded(ctx.deps.loadFile(ctx.job.fileId))
  if (!current(source, ctx.job) || await ctx.run.guarded(isPreviewPending(source))) {
    if (await ctx.owns()) await removeJob(ctx.root, ctx.job)
    return undefined
  }
  return source
}

function remoteParams(ctx: JobExecutionContext, source: SourceFile): Record<string, unknown> {
  const params: Record<string, unknown> = {
    mimeType: source.mimeType,
    sizeBytes: source.sizeBytes.toString(),
    renditionVersion: ctx.job.version,
  }
  if (ctx.job.kind === 'video') {
    params.ratePolicy = VIDEO_PLAYBACK_POLICY
    params.compressed = source.compressedVersion === sourceVersion(source)
    params.storyboard = mediaConfig.storyboard
    if (mediaConfig.tiers !== undefined) params.tiers = mediaConfig.tiers
  }
  return params
}

async function renderRemote(ctx: JobExecutionContext, source: SourceFile): Promise<Rendered> {
  const dispatch = ctx.deps.dispatch
  if (dispatch === undefined) throw new Error('Processing dispatcher unavailable')
  const options = {
    dispatch,
    userId: ctx.job.userId,
    task: ctx.job.kind === 'image' ? 'image.rendition' as const : 'video.rendition' as const,
    sourceRef: { id: source.id, version: sourceVersion(source), size: Number(source.sizeBytes) },
    scratch: ctx.scratch,
    outputDir: ctx.output,
    params: remoteParams(ctx, source),
    signal: ctx.run.signal,
    maxBytes: jobLimit(ctx.job.kind),
    priority: await hasForegroundMarker(ctx.dir)
      ? (ctx.job.kind === 'video' ? FOREGROUND_VIDEO_PRIORITY : FOREGROUND_IMAGE_PRIORITY) : 0,
    check: async () => await ctx.owns() && await sourceStillAllowed(ctx),
  }
  return ctx.job.kind === 'image'
    ? await renderRemoteImage(options)
    : await renderRemoteVideo(options)
}

async function sourceStillAllowed(ctx: JobExecutionContext): Promise<boolean> {
  const source = await ctx.run.guarded(ctx.deps.loadFile(ctx.job.fileId))
  return current(source, ctx.job) && !await ctx.run.guarded(isPreviewPending(source))
}

function assertRendered(rendered: Rendered): void {
  const state: string = rendered.state
  if (state !== 'ready' && state !== 'original') throw new Error('invalid renderer result')
}

export async function renderPrepared(
  ctx: JobExecutionContext,
  source: SourceFile,
): Promise<{ rendered: Rendered } | undefined> {
  if (source.provider !== 's3' || !Number.isSafeInteger(Number(source.sizeBytes))) throw new Error('source unavailable')
  if (await loadCurrentSource(ctx) === undefined) return undefined
  const rendered = await ctx.run.guarded(renderRemote(ctx, source))
  assertRendered(rendered)
  return { rendered }
}
