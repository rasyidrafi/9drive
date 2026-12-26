import {
  mediaTaskLabels,
  mediaWorkerStatusLabels,
  type MediaTask,
  type MediaWorkerStatus,
} from './media'

const mediaTaskLabelMap = new Map(Object.entries(mediaTaskLabels))

export function mediaTaskLabel(task: MediaTask) {
  return mediaTaskLabelMap.get(task) ?? task
}

const statusLabelMap = new Map(Object.entries(mediaWorkerStatusLabels))

export function mediaWorkerStatusLabel(status: MediaWorkerStatus) {
  return statusLabelMap.get(status) ?? status
}
