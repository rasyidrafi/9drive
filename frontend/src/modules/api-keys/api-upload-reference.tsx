import { BookOpen, Clipboard } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { API_URL } from '@/lib/api'
import { useClipboardStatus } from './use-clipboard-status'

const uploadPath = `${API_URL.replace(/\/+$/, '')}/api/v1/uploads`
const uploadEndpoint = typeof window === 'undefined' ? uploadPath : new URL(uploadPath, window.location.origin).href
const shellEndpoint = `'${uploadEndpoint.replaceAll("'", "'\"'\"'")}'`

const curlExample = `# Save your key in NINE_DRIVE_API_KEY on this machine.
bytes=$(wc -c < hello.txt | tr -d '[:space:]')
metadata=$(printf '[{"fieldName":"file-0","fileName":"hello.txt","mimeType":"text/plain","sizeBytes":"%s"}]' "$bytes")
printf 'Authorization: Bearer %s\\n' "\${NINE_DRIVE_API_KEY:?Set your API key}" | \\
curl --fail-with-body ${shellEndpoint} --header @- \\
  --form-string "filesMeta=$metadata" \\
  -F 'file-0=@hello.txt;type=text/plain'`

const jsExample = `// Run locally with Node.js 20+; do not ship this key to a browser.
import { readFile } from 'node:fs/promises'

const key = process.env.NINE_DRIVE_API_KEY
if (!key) throw new Error('Set NINE_DRIVE_API_KEY')

const fileName = 'hello.txt'
const mimeType = 'text/plain'
const file = new Blob([await readFile(fileName)], { type: mimeType })
const form = new FormData()
form.append('filesMeta', JSON.stringify([
  { fieldName: 'file-0', fileName, mimeType, sizeBytes: String(file.size) },
]))
form.append('file-0', file, fileName)

const response = await fetch(${JSON.stringify(uploadEndpoint)}, {
  method: 'POST',
  headers: { Authorization: \`Bearer \${key}\` },
  body: form,
})
if (!response.ok) throw new Error(\`Upload failed (\${response.status})\`)`

export function ApiUploadReference() {
  const { status, copy } = useClipboardStatus()
  return (
    <Card className="api-reference" role="region" aria-labelledby="api-reference-title">
      <div className="api-section-heading api-reference-heading"><BookOpen size={17} aria-hidden="true" /><h2 id="api-reference-title">Upload API</h2></div>
      <p className="mt-1 text-sm text-dim">Multipart uploads use the same storage routing as uploads in My drive. Send <code>filesMeta</code> before the file fields.</p>
      <div className="api-reference-example">
        <div className="api-reference-caption">
          <h3>Endpoint</h3>
          <Button variant="outline" size="sm" type="button" aria-label="Copy endpoint URL" onClick={() => void copy(uploadEndpoint, { label: 'Endpoint URL' })}><Clipboard size={15} aria-hidden="true" />Copy</Button>
        </div>
        <p className="api-code wrap-anywhere"><code><strong className="text-accent">POST</strong> {uploadEndpoint}</code></p>
      </div>
      <div className="api-reference-example">
        <h3>Authorization</h3>
        <p className="api-code wrap-anywhere"><code>Authorization: Bearer &lt;your-api-key&gt;</code></p>
        <p className="text-sm text-dim">Keep the key in a server-side secret or a local environment variable. Don’t put it in browser code.</p>
      </div>
      {([['cURL', curlExample], ['JavaScript', jsExample]] as const).map(([label, example]) => (
        <div className="api-reference-example" key={label}>
          <div className="api-reference-caption">
            <h3>{label}</h3>
            <Button variant="outline" size="sm" type="button" aria-label={`Copy ${label} example`} onClick={() => void copy(example, { label: `${label} example` })}><Clipboard size={15} aria-hidden="true" />Copy</Button>
          </div>
          <pre className="api-code" tabIndex={0} aria-label={`${label} upload example`}><code>{example}</code></pre>
        </div>
      ))}
      <p className="text-sm text-dim" role="status">{status}</p>
    </Card>
  )
}
