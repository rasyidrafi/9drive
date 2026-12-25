import assert from 'node:assert/strict'
import test, { after, before } from 'node:test'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createServer } from 'vite'

const here = new URL('.', import.meta.url)
const read = (name) => readFile(fileURLToPath(new URL(name, here)), 'utf8')
const cssPath = fileURLToPath(new URL('../src/modules/settings/compression-review.css', here))

let vite
let exported

before(async () => {
  vite = await createServer({
    configFile: false,
    envFile: false,
    resolve: { alias: { '@': fileURLToPath(new URL('../src', import.meta.url)) } },
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  })
  exported = await vite.ssrLoadModule('/src/modules/settings/compression-review.tsx')
})
after(() => vite?.close())

const job = {
  id: 'job-1',
  fileId: 'file-1',
  name: 'Holiday photo.jpg',
  mimeType: 'image/jpeg',
  outputMime: 'image/webp',
  originalBytes: '1048576',
  outputBytes: '734003',
  expiresAt: '2030-01-10T12:00:00.000Z',
}

test('review helpers format formats, media kinds and exact savings', async () => {
  const { formatCompressionMime, compressionMediaKind, compressionSavings, relativeExpiry } = exported
  assert.equal(formatCompressionMime('image/webp'), 'WebP')
  assert.equal(formatCompressionMime('IMAGE/JPEG; charset=binary'), 'JPEG')
  assert.equal(formatCompressionMime('video/mp4'), 'MP4')
  assert.equal(formatCompressionMime('application/x-custom'), 'X-CUSTOM')
  assert.equal(formatCompressionMime(null), 'Unknown')
  assert.equal(formatCompressionMime(''), 'Unknown')

  assert.equal(compressionMediaKind('image/jpeg'), 'image')
  assert.equal(compressionMediaKind('video/mp4'), 'video')
  assert.equal(compressionMediaKind('application/pdf'), null)
  assert.equal(compressionMediaKind(undefined), null)

  // Exact 5% boundary: output * 100 <= original * 95.
  assert.equal(compressionSavings('100', '95').meetsThreshold, true)
  assert.equal(compressionSavings('100', '96').meetsThreshold, false)
  assert.equal(compressionSavings('100', '95').savedBytes, 5n)
  assert.equal(compressionSavings('100', '95').percent, 5)
  assert.equal(compressionSavings('100', '100').meetsThreshold, false)
  assert.equal(compressionSavings('100', '120').meetsThreshold, false)
  // Beyond Number.MAX_SAFE_INTEGER stays exact.
  const hugeOriginal = '900719925474099300'
  const hugeOutput = '855683929200394335'
  assert.equal(compressionSavings(hugeOriginal, hugeOutput).meetsThreshold, true)
  assert.equal(compressionSavings(hugeOriginal, '855683929200394336').meetsThreshold, false)
  for (const [original, output] of [
    [null, '95'], ['100', null], ['0', '0'], ['100', '0'], ['abc', '95'], ['-100', '95'], ['1.5', '1'],
  ]) assert.equal(compressionSavings(original, output), null)

  assert.equal(relativeExpiry(null), '')
  assert.equal(relativeExpiry('not-a-date'), '')
  const now = Date.parse('2030-01-01T00:00:00.000Z')
  assert.equal(relativeExpiry('2030-01-01T00:00:00.000Z', now), 'expired')
  assert.equal(relativeExpiry('2030-01-01T00:00:30.000Z', now), 'in less than a minute')
  assert.equal(relativeExpiry('2030-01-01T00:01:00.000Z', now), 'in 1 minute')
  assert.equal(relativeExpiry('2030-01-01T02:00:00.000Z', now), 'in 2 hours')
  assert.equal(relativeExpiry('2030-01-08T00:00:00.000Z', now), 'in 7 days')
})

test('preview URL scopes the short-lived token to job and side, never a bearer token', () => {
  const { compressionPreviewUrl } = exported
  assert.match(
    compressionPreviewUrl('job/1', 'original', 'tok en&x'),
    /\/compression\/jobs\/job%2F1\/original\?token=tok%20en%26x$/,
  )
  assert.match(compressionPreviewUrl('job-1', 'output', 't'), /\/compression\/jobs\/job-1\/output\?token=t$/)
  const built = compressionPreviewUrl('job-1', 'original', 'scoped-preview-token')
  assert.doesNotMatch(built, /authorization|bearer|access_token/i)
  const params = new URL(built, 'https://example.test').searchParams
  assert.deepEqual([...params.keys()], ['token'])
  assert.equal(params.get('token'), 'scoped-preview-token')
})

test('review renders original and compressed panes side by side with sizes, savings and expiry', () => {
  const { CompressionReview } = exported
  const html = renderToStaticMarkup(createElement(CompressionReview, {
    job, onClose() {}, onChanged() {},
  }))
  assert.match(html, /<dialog[^>]*aria-labelledby="[^"]+-title"/)
  assert.match(html, /Review compressed copy/)
  assert.match(html, /Holiday photo\.jpg/)
  assert.match(html, /class="compression-review__grid"/)
  assert.match(html, /id="[^"]+-original"[^>]*>Original</)
  assert.match(html, /id="[^"]+-output"[^>]*>Compressed</)
  assert.equal(html.match(/class="compression-review__pane"/g)?.length, 2)
  assert.match(html, /JPEG/)
  assert.match(html, /WebP/)
  assert.match(html, /1\.00 MB/)
  assert.match(html, /716\.80 KB/)
  assert.match(html, /Saved/)
  assert.match(html, /307\.20 KB \(30%\)/)
  assert.match(html, /Output expires/)
  assert.match(html, /<time dateTime="2030-01-10T12:00:00\.000Z">/)
  assert.match(html, /Replacing permanently deletes the original/)
  assert.match(html, /Keep original/)
  assert.match(html, /Replace original/)
  assert.match(html, /aria-busy="true"/)
  assert.doesNotMatch(html, /Preview could not be loaded/)
})

test('missing output or insufficient savings disable replacement with an accessible reason', () => {
  const { CompressionReview } = exported
  const noOutput = renderToStaticMarkup(createElement(CompressionReview, {
    job: { ...job, outputMime: null, outputBytes: null, expiresAt: null },
    onClose() {}, onChanged() {},
  }))
  assert.match(noOutput, /Compressed output is unavailable\./)
  assert.match(noOutput, /No review expiration is set\./)
  assert.match(noOutput, /Compressed output is unavailable, so the original cannot be replaced\./)
  const replace = noOutput.match(/<button[^>]*aria-describedby="([^"]+)"[^>]*>Replace original<\/button>/)
  assert.ok(replace, 'replace button should be described by its blocked reason')
  assert.match(noOutput, new RegExp(`id="${replace[1]}"`))
  assert.match(replace[0], /disabled=""/)

  const lowSavings = renderToStaticMarkup(createElement(CompressionReview, {
    job: { ...job, outputBytes: '1040000' },
    onClose() {}, onChanged() {},
  }))
  assert.match(lowSavings, /does not meet the required 5% size reduction/)
  assert.match(lowSavings, /<button[^>]*disabled=""[^>]*>Replace original<\/button>/)

  const nonPreviewable = renderToStaticMarkup(createElement(CompressionReview, {
    job: { ...job, mimeType: 'application/pdf', outputMime: 'application/pdf' },
    onClose() {}, onChanged() {},
  }))
  assert.match(nonPreviewable, /Preview is not available for this file type\./)
})

test('video review labels formats and the source uses native controls for both panes', async () => {
  const { CompressionReview } = exported
  const html = renderToStaticMarkup(createElement(CompressionReview, {
    job: {
      ...job,
      name: 'Trip clip.mov',
      mimeType: 'video/quicktime',
      outputMime: 'video/mp4',
      originalBytes: '104857600',
      outputBytes: '52428800',
    },
    onClose() {}, onChanged() {},
  }))
  assert.match(html, /MOV/)
  assert.match(html, /MP4/)
  assert.match(html, /50\.00 MB \(50%\)/)
  const source = await read('../src/modules/settings/compression-review.tsx')
  assert.match(source, /kind === 'video'/)
  assert.match(source, /<video[\s\S]*?src=\{url\}[\s\S]*?controls[\s\S]*?preload="metadata"[\s\S]*?playsInline/)
  assert.match(source, /aria-label=\{`\$\{title\} video: \$\{job\.name\}`\}/)
  assert.match(source, /<img[\s\S]*?src=\{url\}[\s\S]*?alt=\{`\$\{title\}: \$\{job\.name\}`\}/)
  assert.match(source, /onLoadedMetadata=/)
  assert.match(source, /onError=\{\(\) => markFailed\(side\)\}/)
})

test('source keeps preview token POST-only and never puts a bearer token in a URL', async () => {
  const source = await read('../src/modules/settings/compression-review.tsx')
  assert.match(source, /export function CompressionReview\(/)
  assert.match(source, /apiFetch<\{ token\?: unknown \}>\(`\/compression\/jobs\/\$\{encodeURIComponent\(job\.id\)\}\/preview`, \{/)
  assert.match(source, /method: 'POST',\s*body: JSON\.stringify\(\{\}\),\s*signal: controller\.signal/)
  assert.match(source, /async function runAction\(action: 'replace' \| 'discard'\)/)
  assert.match(source, /apiFetch<void>\(`\/compression\/jobs\/\$\{encodeURIComponent\(job\.id\)\}\/\$\{action\}`, \{\s*method: 'POST',\s*body: JSON\.stringify\(\{\}\),/)
  assert.match(source, /compressionPreviewUrl\(job\.id, side, token\)/)
  // A late preview response is ignored after unmount or job change.
  assert.match(source, /let active = true/)
  assert.match(source, /controller\.abort\(\)/)
  assert.match(source, /if \(!active\) return/)
  assert.match(source, /tokenState\.jobId === job\.id/)
  // Replace requires explicit confirmation and the permanent warning stays visible.
  assert.match(source, /Replacing permanently deletes the original/)
  assert.match(source, /Replace original permanently\?/)
  assert.match(source, /setConfirming\(true\)/)
  assert.match(source, /onChanged\(\)\s*onClose\(\)/)
  assert.equal(source.includes('localStorage'), false)
  assert.equal(source.includes('sessionStorage'), false)
  assert.equal(source.includes('Authorization'), false)
  assert.equal(source.includes('access_token'), false)
})

test('stylesheet is scoped to the review dialog, supports themes and stacks on mobile', async () => {
  const css = await readFile(cssPath, 'utf8')
  assert.match(css, /\.compression-review-dialog\[open\]/)
  assert.match(css, /\.compression-review__grid/)
  assert.match(css, /grid-template-columns: repeat\(2, minmax\(0, 1fr\)\)/)
  assert.match(css, /@media \(max-width: 760px\)/)
  assert.match(css, /var\(--surface\)/)
  assert.match(css, /var\(--ink\)/)
  assert.match(css, /var\(--line\)/)
  assert.match(css, /var\(--danger\)/)
  assert.doesNotMatch(css, /(^|\n)\s*(body|html|button|select|input|dialog|\*)\s*[{:,]/)
})
