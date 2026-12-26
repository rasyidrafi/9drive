import { useEffect, useState } from 'react'
import { apiFetch } from '@/lib/api'
import { getStoredUser } from '@/lib/auth'
import type { DetailBox } from '@/lib/detail-box'
import {
  delayDescription,
  jobStatusText,
  workerErrorText,
  type ClassificationLabel,
  type ImageJob,
  type FileTaskStatus,
  type Task,
} from './machine-learning'

export function isImageFile(
  file: { mimeType?: string | null; kind?: string | null } | null | undefined,
): boolean {
  if (getStoredUser()?.role !== 'admin') return false
  const mime = file?.mimeType?.toLowerCase() ?? ''
  if (mime.startsWith('image/')) return true
  return file?.kind === 'image'
}

type Detection = Pick<DetailBox, 'box' | 'score'>
export type Output =
  | { labels: ClassificationLabel[] }
  | { caption: string }
  | { text: string; lines?: (Detection & { text: string })[] }
  | { objects: DetailBox[] }
  | { faceCount: number; faces?: Detection[] }
  | { dimensions: number }
export type DisplayJob = Omit<ImageJob, 'result'> & { output: Output | null }
type Row = { task: Task; status: FileTaskStatus; jobs: DisplayJob[] }
export const detectionTask = 'image.object_detection'
export const sectionOrder = [
  'image.classification',
  'image.ocr',
  'image.caption',
  detectionTask,
  'image.embedding',
] as const
const order: readonly Task[] = [...sectionOrder, 'face.analysis']
const delayClockIntervalMs = 30_000

export function displayBoxes(output: Output): DetailBox[] {
  if ('objects' in output) return output.objects
  if ('faceCount' in output)
    return output.faces?.map(({ box, score }) => ({ box, score, label: 'Face' })) ?? []
  if ('text' in output)
    return output.lines?.map(({ box, score, text }) => ({ box, score, label: text })) ?? []
  return []
}

function groupDetections(rows: Row[]) {
  const jobs = rows
    .filter((row) => row.task === detectionTask || row.task === 'face.analysis')
    .flatMap((row) => row.jobs)
  const objects = jobs.flatMap((job) => (job.output ? displayBoxes(job.output) : []))
  const missingBoxes = jobs.reduce(
    (sum, { output }) =>
      output && 'faceCount' in output
        ? sum + Math.max(0, output.faceCount - (output.faces?.length ?? 0))
        : sum,
    0,
  )
  const pending =
    jobs.find((job) => job.status === 'failed') ?? jobs.find((job) => job.status !== 'completed')
  return { jobs, output: { objects }, missingBoxes, pending }
}

export type TaskSection = NonNullable<ReturnType<typeof taskSection>>

function detectionSection(rows: Row[], detectionRow: Row | undefined) {
  const row = detectionRow ?? rows.find((item) => item.task === 'face.analysis')
  if (!row) return null
  const merged = groupDetections(rows)
  const { jobs, pending: statusJob } = merged
  const state = jobs.length > 0 ? (statusJob?.status ?? 'completed') : row.status
  return { task: detectionTask, merged, jobs, statusJob, state } as const
}

function taskSection(task: (typeof sectionOrder)[number], rows: Row[]) {
  const row = rows.find((item) => item.task === task)
  if (task === detectionTask) return detectionSection(rows, row)
  if (!row) return null
  const { jobs, status: state } = row
  return { task, merged: null, jobs, statusJob: jobs[0], state }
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

function useDelayClock(rows: Row[]) {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    if (!rows.some((row) => row.jobs.some((job) => job.delay))) return
    const timer = window.setInterval(() => setNow(Date.now()), delayClockIntervalMs)
    return () => window.clearInterval(timer)
  }, [rows])
  return now
}

export function useFileImageTaskState(fileId: string) {
  const [multiFrame, setMultiFrame] = useState(false)
  const [active, setActive] = useState<Output | null>(null)
  const [rows, setRows] = useState<Row[]>([])
  const [revision, refresh] = useState(0)
  const [status, setStatus] = useState<'loading' | 'ready' | 'failed'>('loading')
  const now = useDelayClock(rows)
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    setActive(null)
    setStatus('loading')
    void apiFetch<{ tasks: Row[]; multiFrame: boolean }>(
      `/system/ai/files/${encodeURIComponent(fileId)}/results`,
      { signal, cache: 'no-store' },
    )
      .then((data) => {
        if (signal.aborted) return
        setMultiFrame(data.multiFrame)
        setRows(
          [...data.tasks].sort(
            (left, right) => order.indexOf(left.task) - order.indexOf(right.task),
          ),
        )
        setStatus('ready')
      })
      .catch(() => {
        if (!signal.aborted) setStatus('failed')
      })
    return () => controller.abort()
  }, [fileId, revision])
  return {
    active,
    setActive,
    multiFrame,
    rows,
    now,
    status,
    refresh: () => refresh((value) => value + 1),
  }
}

export function taskSections(rows: Row[]) {
  return sectionOrder.map((task) => taskSection(task, rows)).filter((section) => section !== null)
}
