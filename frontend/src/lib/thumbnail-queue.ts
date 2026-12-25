import { requestThumbnail } from './api'
import { createThumbnailScheduler, type ThumbnailPriority, type ThumbnailSchedulerStats } from './thumbnail-scheduler'

const scheduler = createThumbnailScheduler({ request: requestThumbnail, observeNetwork: true })

export function scheduleThumbnail(path: string, priority: ThumbnailPriority) {
  return scheduler.schedule(path, priority)
}

export function getThumbnailSchedulerStats(): ThumbnailSchedulerStats {
  return scheduler.stats()
}
