import { useEffect, useState } from 'react'
import { supportsMediaResults } from './file-image-task-state'
import { api } from './settings-ml-api'

export { FileImageTasks } from './file-image-tasks'

export function useMediaResultsAvailable(file: Parameters<typeof supportsMediaResults>[0]) {
  const supported = supportsMediaResults(file)
  const video = supported && file?.mimeType?.toLowerCase().startsWith('video/') === true
  const [enabled, setEnabled] = useState(false)
  useEffect(() => {
    if (!video) return
    const controller = new AbortController()
    const { signal } = controller
    void api.policy(signal).then(policy => {
      if (!signal.aborted) setEnabled(policy.videoFaceEnabled === true)
    }).catch(() => {
      if (!signal.aborted) setEnabled(false)
    })
    return () => controller.abort()
  }, [video])
  return supported && (!video || enabled)
}
