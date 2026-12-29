import { requestReadyPeopleThumbnail, requestThumbnail } from './api'
import {
  createThumbnailScheduler,
  type ThumbnailScheduleRequest,
  type ThumbnailSchedulerStats,
} from './thumbnail-scheduler'

const requestReady = import.meta.env.MODE === 'ai' ? requestReadyPeopleThumbnail : undefined
const scheduler = createThumbnailScheduler({
  request: requestThumbnail,
  requestReady,
  observeNetwork: true,
})

export function scheduleThumbnail(request: ThumbnailScheduleRequest) {
  return scheduler.schedule(request)
}

export function getThumbnailSchedulerStats(): ThumbnailSchedulerStats {
  return scheduler.stats()
}
