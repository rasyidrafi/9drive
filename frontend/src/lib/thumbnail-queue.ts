import { requestThumbnail } from './api'
import {
  createThumbnailScheduler,
  type ThumbnailScheduleRequest,
  type ThumbnailSchedulerStats,
} from './thumbnail-scheduler'

const scheduler = createThumbnailScheduler({
  request: requestThumbnail,
  observeNetwork: true,
})

export function scheduleThumbnail(request: ThumbnailScheduleRequest) {
  return scheduler.schedule(request)
}

export function getThumbnailSchedulerStats(): ThumbnailSchedulerStats {
  return scheduler.stats()
}
