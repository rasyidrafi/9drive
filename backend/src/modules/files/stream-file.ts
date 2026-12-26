import type { ConnectedAccount, File } from '@prisma/client'
import { streamGoogleFile } from './stream-google-file.js'
import { streamS3File } from '../s3/s3.service.js'
import type { StreamFileOptions } from './stream-options.js'

type FileWithAccount = File & { connectedAccount: ConnectedAccount }
export function streamProviderFile(file: FileWithAccount, options: StreamFileOptions) {
  if (options.disposition === 'inline') {
    // WHY: A provider response must not turn an embedded preview into a scriptable app document.
    options.res.setHeader('X-Content-Type-Options', 'nosniff')
    options.res.setHeader('Referrer-Policy', 'no-referrer')
    options.res.setHeader('Content-Security-Policy', "script-src 'none'; base-uri 'none'; form-action 'none'")
  }
  if (file.provider === 's3') return streamS3File(file, options)
  return streamGoogleFile(file, options)
}
