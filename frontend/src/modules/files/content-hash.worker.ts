import { hashUploadContents } from '@/modules/files/content-hash-core'

self.onmessage = ({ data }: MessageEvent<File>) => {
  void hashUploadContents(data).then(
    (result) => self.postMessage(result),
    () => self.postMessage(null),
  )
}
