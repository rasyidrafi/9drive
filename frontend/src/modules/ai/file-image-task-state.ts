import { useCallback, useEffect, useRef, useState } from 'react'
import { apiFetch } from '@/lib/api'
import { getStoredUser } from '@/lib/auth'
import type { DetailBox } from '@/lib/detail-box'
import { peopleInvalidatedEvent } from '@/lib/thumbnail-session'
import {
  delayDescription,
  jobStatusText,
  workerErrorText,
  type ClassificationLabel,
  type ImageJob,
  type Task,
} from './machine-learning'

const supportedVideoTypes = new Set(['video/mp4', 'video/quicktime', 'video/webm'])

export function supportsMediaResults(
  file: { mimeType?: string | null; kind?: string | null } | null | undefined,
): boolean {
  if (getStoredUser()?.role !== 'admin') return false
  const mime = file?.mimeType?.toLowerCase() ?? ''
  if (mime.startsWith('image/') || supportedVideoTypes.has(mime)) return true
  return file?.kind === 'image'
}
export type FramePerson = { id: string; personId: string | null; name: string | null; profileId: string; revision: number; ignored: boolean; representativeFrameIndex?: number }
export type DetectionFrame = Pick<DetailBox, 'score' | 'box'> & { frameIndex: number; timestampMs: number; person?: FramePerson }

export type DetectionGroup = {
  box: DetailBox
  frames: DetectionFrame[]
  isFace: boolean
}
export type Output =
  | { labels: ClassificationLabel[] }
  | { caption: string }
  | { text: string; lines?: (Pick<DetailBox, 'box' | 'score'> & { text: string })[] }
  | { detections: DetectionGroup[] }
  | { dimensions: number }
export type DisplayJob = ImageJob & { output: Output | null; multiFrame: boolean; profileLabel?: string }
export type TaskSection = { task: Task; jobs: DisplayJob[] }
export const sectionOrder = [
  'image.classification',
  'image.ocr',
  'image.caption',
  'image.object_detection',
  'face.analysis',
  'image.embedding',
] as const
const delayClockIntervalMs = 30_000

export function displayBoxes(output: Output): DetailBox[] {
  if ('text' in output)
    return output.lines?.map(({ box, score, text }) => ({ box, score, label: text })) ?? []
  return []
}

export function selectedJob(jobs: readonly DisplayJob[], id: string | null): DisplayJob | undefined {
  return jobs.find(job => job.id === id) ?? jobs.find(job => job.resultId !== null) ?? jobs[0]
}

export function jobMessage(job: DisplayJob, now: number) {
  return (
    delayDescription(job, now) ??
    (job.status === 'failed'
      ? workerErrorText(job.errorCode)
      : job.status === 'completed'
        ? 'Result unavailable.'
        : jobStatusText(job, now))
  )
}

function useDelayClock(rows: TaskSection[]) {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    if (!rows.some((row) => row.jobs.some((job) => job.delay))) return
    const timer = window.setInterval(() => setNow(Date.now()), delayClockIntervalMs)
    return () => window.clearInterval(timer)
  }, [rows])
  return now
}

export function useFileImageTaskState(fileId: string) {
  const [active, setActive] = useState<string | null>(null)
  const [rows, setRows] = useState<TaskSection[]>([])
  const [revision, setRevision] = useState(0)
  const [settledRevision, setSettledRevision] = useState(-1)
  const [status, setStatus] = useState<'loading' | 'ready' | 'failed'>('loading')
  const requestGeneration = useRef(0)
  const now = useDelayClock(rows)
  const refresh = useCallback(() => {
    requestGeneration.current++
    setRevision(value => value + 1)
  }, [])
  useEffect(() => {
    const invalidate = () => refresh()
    window.addEventListener(peopleInvalidatedEvent, invalidate)
    return () => window.removeEventListener(peopleInvalidatedEvent, invalidate)
  }, [refresh])
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    const request = ++requestGeneration.current
    setActive(null)
    void apiFetch<{ tasks: TaskSection[] }>(
      `/system/ai/files/${encodeURIComponent(fileId)}/results`,
      { signal, cache: 'no-store' },
    )
      .then((data) => {
        if (signal.aborted || request !== requestGeneration.current) return
        setRows(
          [...data.tasks].sort(
            (left, right) => sectionOrder.indexOf(left.task) - sectionOrder.indexOf(right.task),
          ),
        )
        setSettledRevision(revision)
        setStatus('ready')
      })
      .catch(() => {
        if (!signal.aborted && request === requestGeneration.current) setStatus('failed')
      })
    return () => controller.abort()
  }, [fileId, revision])
  return {
    active,
    setActive,
    rows,
    now,
    status,
    refreshing: status === 'ready' && revision !== settledRevision,
    refresh,
  }
}
