import {
  describeGrant,
  isExactTarget,
  runChoices,
  type AiPolicy,
  type Builtins,
  type ImageWorker,
  type Target,
  type createBackfillRunner,
} from './machine-learning'

export type BackfillRunner = ReturnType<typeof createBackfillRunner>
export type BackfillProgress = ReturnType<BackfillRunner['getSnapshot']>
export type BackfillConsents = { consent: boolean; faceConsent: boolean; videoConsent: boolean }
export type BackfillTrial = 'image' | 'video' | null
export type BackfillView = ReturnType<typeof resolveBackfillView>

export const emptyBackfillConsents: BackfillConsents = {
  consent: false,
  faceConsent: false,
  videoConsent: false,
}

function sameTargetFor(progressTarget: Target | null, current: Target | undefined): boolean {
  return (
    progressTarget === null ||
    current === undefined ||
    describeGrant(progressTarget.grant) === describeGrant(current.grant)
  )
}

function includesVideosFor(progressTarget: Target | null): boolean {
  return (
    progressTarget !== null &&
    isExactTarget(progressTarget) &&
    progressTarget.videoFaceConsent === true
  )
}

function confirmedFor({
  face,
  videoEnabled,
  includesVideos,
  consents,
}: {
  face: boolean
  videoEnabled: boolean
  includesVideos: boolean
  consents: BackfillConsents
}) {
  return (
    consents.consent &&
    (!face || consents.faceConsent) &&
    (!includesVideos || (videoEnabled && consents.videoConsent))
  )
}

function signatureFor({
  current,
  selected,
  policy,
}: {
  current: Target | undefined
  selected: ReturnType<typeof runChoices>[number] | undefined
  policy: AiPolicy | null
}) {
  return JSON.stringify([current, selected?.detail, policy?.videoFaceEnabled])
}

export function resolveBackfillView({
  workers,
  policy,
  builtins,
  unavailable,
  selection,
  progress,
  consents,
}: {
  workers: ImageWorker[]
  policy: AiPolicy | null
  builtins: Builtins
  unavailable: boolean
  selection: string
  progress: BackfillProgress
  consents: BackfillConsents
}) {
  const choices = runChoices({ workers, policy, builtins })
  const selected = choices.find((choice) => choice.task === selection)
  const current = selected?.target
  const target = progress.target ?? current
  const sameTarget = sameTargetFor(progress.target, current)
  const face = target?.grant.task === 'face.analysis'
  const videoEnabled = face && policy?.videoFaceEnabled === true && !unavailable
  const includesVideos = includesVideosFor(progress.target)
  const confirmed = confirmedFor({ face, videoEnabled, includesVideos, consents })
  return {
    progress,
    choices,
    selected,
    current,
    target,
    sameTarget,
    canRun: Boolean(current && sameTarget) && !unavailable,
    face,
    videoEnabled,
    includesVideos,
    confirmed,
    inProgress: progress.phase === 'running' || progress.phase === 'pausing',
    signature: signatureFor({ current, selected, policy }),
    needsPause: needPause({ current, sameTarget, includesVideos, videoEnabled }),
  }
}

function needPause({
  current,
  sameTarget,
  includesVideos,
  videoEnabled,
}: {
  current: Target | undefined
  sameTarget: boolean
  includesVideos: boolean
  videoEnabled: boolean
}) {
  return current === undefined || !sameTarget || (includesVideos && !videoEnabled)
}

export function resolveQueuedTarget({
  current,
  consents,
  videoEnabled,
}: {
  current: Target
  consents: BackfillConsents
  videoEnabled: boolean
}): Target {
  if (!isExactTarget(current)) return current
  return {
    ...current,
    faceConsent: consents.faceConsent ? true : undefined,
    videoFaceConsent: videoEnabled && consents.videoConsent ? true : undefined,
  }
}
