import { recoveryCapabilities } from './capabilities.js'
import { verifiedGifCoverage } from './coverage.js'
import { planBmffRecovery } from './bmff-plan.js'
import { identifyMedia } from './identify.js'
import { planImageRepair } from './image-plan.js'
import { renderRecoveryGif } from './gif-presentation.js'
import { renderRecoveryRaster } from './raster-presentation.js'
import { renderRecoveryVideo } from './render-video.js'
import { renderRecoveryImage } from './render-image.js'
import type { RenderPresentation } from './render-types.js'

export async function identifyRecoveryCandidate(asset: RenderAsset, signal: AbortSignal) {
  const identity = await identifyMedia(asset, signal)
  const profile = recoveryCapabilities.find(({ format, kind }) => format === identity.format && kind === identity.kind)
  if (identity.kind === 'not_media') {
    return { attempt: false, detectedKind: identity.kind, outcome: 'NOT_MEDIA' as const, format: identity.format, reason: 'NOT_VISUAL_MEDIA' }
  }
  return { attempt: profile !== undefined && asset.size <= profile.inputLimit, detectedKind: identity.kind,
    outcome: 'UNAVAILABLE' as const, format: identity.format,
    reason: profile === undefined ? 'UNSUPPORTED_RECOVERY_PROFILE' : 'DECODE_BUDGET_EXCEEDED' }
}

export const renderPresentation: RenderPresentation = async (asset, options) => {
  const { signal } = options
  const { attempt, outcome, format, reason } = await identifyRecoveryCandidate(asset, signal)
  if (!attempt) return { kind: outcome, reason }
  try {
    if (format === 'bmff') return await renderBmff(asset, options)
    if (format === 'gif') return await renderGif(asset, options)
    const result = await renderImage(asset, { ...options, format })
    return result === null ? unsupported() : compatiblePresentation(asset, result)
  } catch (error) {
    signal.throwIfAborted()
    const reason = error instanceof Error ? terminalReasons.get(error.message) : undefined
    if (reason !== undefined) return { kind: 'UNAVAILABLE', reason }
    throw error
  }
}

const terminalReasons = new Map([
  ['DECODE_BUDGET_EXCEEDED', 'DECODE_BUDGET_EXCEEDED'], ['Video decode budget exceeded', 'DECODE_BUDGET_EXCEEDED'],
  ['Movie header too large', 'DECODE_BUDGET_EXCEEDED'], ['VALIDATION_FAILED', 'VALIDATION_FAILED'],
  ['Unsafe or unsupported compression output', 'VALIDATION_FAILED'], ['Invalid container', 'INCOMPLETE_STRUCTURE'],
  ['Invalid box extent', 'INCOMPLETE_STRUCTURE'], ['AMBIGUOUS_PRESENTATION', 'AMBIGUOUS_PRESENTATION'],
  ['Missing movie header', 'INCOMPLETE_STRUCTURE'], ['Unsupported track inventory', 'UNSUPPORTED_FEATURE'],
  ['Unsupported video stream', 'UNSUPPORTED_FEATURE'], ['Disabled track', 'AMBIGUOUS_PRESENTATION'],
  ['Unproven frame timing', 'TIMELINE_UNPROVEN'], ['Frame timeline mismatch', 'TIMELINE_UNPROVEN'],
  ['Audio duration mismatch', 'TIMELINE_UNPROVEN'], ['Missing or delayed audio', 'TIMELINE_UNPROVEN'],
])
function compatiblePresentation(asset: RenderAsset, result: { repaired: boolean; mime: string }) {
  if (result.repaired) return { kind: 'REPAIRED' as const, mime: result.mime }
  return asset.mimeType === result.mime ? { kind: 'UNCHANGED' as const } : { kind: 'NORMAL' as const, mime: result.mime }
}

const unsupported = () => ({ kind: 'UNAVAILABLE', reason: 'UNSUPPORTED_RECOVERY_PROFILE' } as const)

type RenderAsset = Parameters<RenderPresentation>[0]
type RenderOptions = Parameters<RenderPresentation>[1]
async function renderBmff(asset: RenderAsset, options: RenderOptions) {
  const plan = await planBmffRecovery(asset, options.signal)
  const result = await renderRecoveryVideo(plan?.asset ?? asset, { ...options, format: 'mp4',
    expectedFrames: plan?.frames, expectedDurationMs: plan?.durationMs, sourceBytesBeforeRepair: plan === null ? undefined : asset.size })
  return result === null ? unsupported() : compatiblePresentation(asset, { ...result, repaired: plan !== null })
}

async function renderGif(asset: RenderAsset, options: RenderOptions): ReturnType<RenderPresentation> {
  const result = await renderRecoveryGif(asset, options)
  if (result === null) return unsupported()
  if (result.coverage === undefined) return compatiblePresentation(asset, result)
  const coverage = verifiedGifCoverage(result.coverage)
  return coverage === undefined ? unsupported() : { kind: 'PARTIAL', mime: 'image/gif', coverage }
}

async function renderImage(asset: RenderAsset, options: RenderOptions & { format: string }) {
  const { format, signal } = options
  if (format !== 'webp') return await renderRecoveryRaster(asset, options)
  const repair = await planImageRepair(asset, { format, signal })
  const result = await renderRecoveryImage(repair?.asset ?? asset, options)
  return result === null ? null : { ...result, repaired: repair !== null }
}
