import {
  isExactTarget,
  runChoices,
  sameRunTarget,
  type AiPolicy,
  type AiProfile,
  type Builtins,
  type ImageWorker,
  type RunChoice,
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
    (current !== undefined && sameRunTarget(progressTarget, current))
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
  profiles,
  unavailable,
  selection,
  progress,
  consents,
}: {
  workers: ImageWorker[]
  policy: AiPolicy | null
  builtins: Builtins
  profiles: readonly AiProfile[]
  unavailable: boolean
  selection: string
  progress: BackfillProgress
  consents: BackfillConsents
}) {
  const savedProfiles = profiles.filter(profile => policy?.tasks.some(row =>
    row.task === profile.task && 'profileId' in row && row.profileId === profile.id))
  const choices = runChoices({ workers, profiles: savedProfiles, builtins })
  const candidates = choices.filter(choice => choice.task === selection)
  const selected = candidates.find(choice => choice.target && sameTargetFor(progress.target, choice.target)) ?? candidates.at(0)
  const current = selected?.target
  const target = progress.target ?? current
  const sameTarget = sameTargetFor(progress.target, current)
  const face = isFaceTarget(target)
  const videoEnabled = allowVideoBackfill({ face, selected, policy, unavailable })
  const includesVideos = includesVideosFor(progress.target)
  const confirmed = confirmedFor({ face, videoEnabled, includesVideos, consents })
  return {
    progress,
    choices,
    selected,
    defaultProfile: savedProfiles.find(profile => profile.task === selection),
    current,
    target,
    sameTarget,
    canRun: Boolean(current && sameTarget) && !unavailable,
    face,
    videoEnabled,
    includesVideos,
    confirmed,
    inProgress: isBackfillRunning(progress),
    signature: signatureFor({ current, selected, policy }),
    needsPause: unavailable || needPause({ current, sameTarget, includesVideos, videoEnabled }),
  }
}

function isFaceTarget(target: Target | undefined) {
  return target?.grant.task === 'face.analysis'
}

function isBackfillRunning({ phase }: BackfillProgress) {
  return phase === 'running' || phase === 'pausing'
}

function allowVideoBackfill({ face, selected, policy, unavailable }: {
  face: boolean; selected: RunChoice | undefined; policy: AiPolicy | null; unavailable: boolean
}): boolean {
  return face && selected?.video === true && policy?.videoFaceEnabled === true && !unavailable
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
