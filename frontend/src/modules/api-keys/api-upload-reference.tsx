import { BookOpen, Clipboard } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { API_URL } from '@/lib/api'
import { useClipboardStatus } from './use-clipboard-status'

const apiPath = `${API_URL.replace(/\/+$/, '')}/api/v1/uploads/resumable`
const endpoint = typeof window === 'undefined' ? apiPath : new URL(apiPath, window.location.origin).href

const statusEndpoint = `'${`${endpoint}/status/SESSION_ID`.replaceAll("'", "'\"'\"'")}'`
const statusExample = `# Replace SESSION_ID with your saved session ID.
printf 'Authorization: Bearer %s\\n' "\${NINE_DRIVE_API_KEY:?Set your API key}" | \\
curl --fail-with-body --header @- ${statusEndpoint}`

const example = `// Run locally with Bun; never put the key in browser code.
const key = Bun.env.NINE_DRIVE_API_KEY
if (!key) throw new Error('Set NINE_DRIVE_API_KEY')
const base = ${JSON.stringify(endpoint)}
const file = Bun.file('hello.txt')
if (!file.size) throw new Error('The file must not be empty')

// Hash the file incrementally; each part is hashed separately below.
const hasher = new Bun.CryptoHasher('sha256')
for await (const chunk of file.stream()) hasher.update(chunk)
const sha256 = hasher.digest('hex')
async function control(path, method, body) {
  const response = await fetch(base + path, {
    method, redirect: 'error',
    headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  if (!response.ok) throw new Error('Upload control failed (HTTP ' + response.status + ')')
  return response.json()
}
const session = await control('/init', 'POST', {
  fileName: 'hello.txt', mimeType: 'text/plain', sizeBytes: String(file.size), sha256,
  allowDuplicate: false,
})
if (session.provider !== 's3' || !session.sessionId ||
    !Number.isSafeInteger(session.partSize) || session.partSize <= 0) {
  throw new Error('Direct S3 upload is unavailable')
}
const id = encodeURIComponent(session.sessionId)
let offset = 0
while (offset < file.size) {
  const bytes = Math.min(session.partSize, file.size - offset)
  const part = file.slice(offset, offset + bytes)
  const partHash = new Bun.CryptoHasher('sha256').update(await part.arrayBuffer()).digest('hex')
  const metadata = { offset, bytes, sha256: partHash }
  const ticket = await control('/part/' + id, 'POST', metadata)
  const target = new URL(ticket.url)
  if (target.protocol !== 'https:' || target.username || target.password ||
      Object.keys(ticket.headers).some(name => /^(authorization|cookie|proxy-authorization)$/i.test(name))) {
    throw new Error('Invalid storage ticket')
  }
  const uploaded = await fetch(target.href, {
    method: 'PUT', body: part, headers: ticket.headers,
    credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
  })
  if (!uploaded.ok) throw new Error('Storage upload failed (HTTP ' + uploaded.status + ')')
  const progress = await control('/ack/' + id, 'POST', metadata)
  if (progress.status === 'completed' && offset + bytes === file.size) break
  if (progress.status !== 'uploading' || offset + bytes >= file.size || Number(progress.offset) !== offset + bytes) {
    throw new Error('Unexpected upload progress')
  }
  offset += bytes
}
console.log('Upload completed')`

export function ApiUploadReference() {
  const { status, copy, toast } = useClipboardStatus()
  return (
    <Card className="api-reference" role="region" aria-labelledby="api-reference-title">
      <div className="api-section-heading api-reference-heading"><BookOpen size={17} aria-hidden="true" /><h2 id="api-reference-title">Upload API</h2></div>
      <p className="mt-1 text-sm text-dim">Upload file parts directly to supported S3 storage. The API handles metadata and signs each part; never send the API key to storage.</p>
      <div className="api-reference-example">
        <h3>Endpoint</h3>
        <p className="api-code wrap-anywhere"><code>{endpoint}</code></p>
        <p className="text-sm text-dim">POST <code>/init</code> with file metadata and the lowercase SHA-256 digest. POST <code>/part/:id</code> to sign a part, PUT it to the returned URL with the returned headers, then POST the same metadata to <code>/ack/:id</code>.</p>
      </div>
      <div className="api-reference-example">
        <h3>Retry, resume and cancel</h3>
        <p className="text-sm text-dim">If a request fails, check GET <code>/status/:id</code> before retrying: its acknowledged offset determines the next part. Request a new signed URL when needed. DELETE <code>/:id</code> cancels an unfinished session. The example below stops on errors; production clients should persist the session and reconcile its status before retrying.</p>
      </div>
      <div className="api-reference-example">
        <div className="api-reference-caption"><h3>Check status with cURL</h3><Button variant="outline" size="sm" type="button" aria-label="Copy status example" onClick={() => void copy(statusExample, { label: 'Status example' })}><Clipboard size={15} aria-hidden="true" />Copy</Button></div>
        <pre className="api-code" aria-label="cURL status example"><code>{statusExample}</code></pre>
      </div>
      <div className="api-reference-example">
        <div className="api-reference-caption"><h3>Bun example</h3><Button variant="outline" size="sm" type="button" aria-label="Copy Bun example" onClick={() => void copy(example, { label: 'Bun example' })}><Clipboard size={15} aria-hidden="true" />Copy</Button></div>
        <p className="text-sm text-dim">Set <code>NINE_DRIVE_API_KEY</code> locally. Keep keys and signed URLs private; do not log them.</p>
        <pre className="api-code" aria-label="Bun upload example"><code>{example}</code></pre>
      </div>
      {toast}
      {status && <p role="alert" className="text-sm text-dim">{status}</p>}
    </Card>
  )
}
