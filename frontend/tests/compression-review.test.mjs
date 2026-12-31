import assert from 'node:assert/strict'
import { afterAll, beforeAll, test } from 'bun:test'
import { readdir, readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createServer } from 'vite'

const here = new URL('.', import.meta.url)
const read = (name) => readFile(fileURLToPath(new URL(name, here)), 'utf8')
const cssPath = fileURLToPath(new URL('../src/modules/settings/compression-review.css', here))

let vite
let exported

beforeAll(async () => {
  vite = await createServer({
    configFile: false,
    envFile: false,
    resolve: { alias: { '@': fileURLToPath(new URL('../src', import.meta.url)) } },
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  })
  exported = await vite.ssrLoadModule('/src/modules/settings/compression-review.tsx')
})
afterAll(() => vite?.close())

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
  assert.equal(compressionSavings({ originalBytes: '100', outputBytes: '95' }).meetsThreshold, true)
  assert.equal(compressionSavings({ originalBytes: '100', outputBytes: '96' }).meetsThreshold, false)
  assert.equal(compressionSavings({ originalBytes: '100', outputBytes: '95' }).savedBytes, 5n)
  assert.equal(compressionSavings({ originalBytes: '100', outputBytes: '95' }).percent, 5)
  assert.equal(compressionSavings({ originalBytes: '100', outputBytes: '100' }).meetsThreshold, false)
  assert.equal(compressionSavings({ originalBytes: '100', outputBytes: '120' }).meetsThreshold, false)
  assert.equal(compressionSavings({ originalBytes: '100', outputBytes: '99', kind: 'video' }).meetsThreshold, true)
  assert.equal(compressionSavings({ originalBytes: '100', outputBytes: '100', kind: 'video' }).meetsThreshold, true)
  assert.equal(compressionSavings({ originalBytes: '100', outputBytes: '101', kind: 'video' }).meetsThreshold, false)
  // Beyond Number.MAX_SAFE_INTEGER stays exact.
  const hugeOriginal = '900719925474099300'
  const hugeOutput = '855683929200394335'
  assert.equal(compressionSavings({ originalBytes: hugeOriginal, outputBytes: hugeOutput }).meetsThreshold, true)
  assert.equal(compressionSavings({ originalBytes: hugeOriginal, outputBytes: '855683929200394336' }).meetsThreshold, false)
  for (const [original, output] of [
    [null, '95'], ['100', null], ['0', '0'], ['100', '0'], ['abc', '95'], ['-100', '95'], ['1.5', '1'],
  ]) assert.equal(compressionSavings({ originalBytes: original, outputBytes: output }), null)

  assert.equal(relativeExpiry(null), '')
  assert.equal(relativeExpiry('not-a-date'), '')
  const now = Date.parse('2030-01-01T00:00:00.000Z')
  assert.equal(relativeExpiry('2030-01-01T00:00:00.000Z', now), 'expired')
  assert.equal(relativeExpiry('2030-01-01T00:00:30.000Z', now), 'in less than a minute')
  assert.equal(relativeExpiry('2030-01-01T00:01:00.000Z', now), 'in 1 minute')
  assert.equal(relativeExpiry('2030-01-01T02:00:00.000Z', now), 'in 2 hours')
  assert.equal(relativeExpiry('2030-01-08T00:00:00.000Z', now), 'in 7 days')
})

test('incomplete output is marked and cannot replace the original even if smaller', async () => {
  const { describeSavings } = await vite.ssrLoadModule('/src/modules/settings/compression-review-model.ts')
  const partial = { ...job, partialFrames: 42 }
  assert.match(describeSavings({ job: partial, outputAvailable: true }).blockedReason, /cannot replace/)
  const html = renderToStaticMarkup(createElement(exported.CompressionReview, { job: partial, onClose() {}, onChanged() {} }))
  assert.match(html, /Incomplete output: 42 verified frames/)
  assert.match(html, /Incomplete output cannot replace the original/)
})

test('preview URL scopes the short-lived token to job and side, never a bearer token', () => {
  const { compressionPreviewUrl } = exported
  assert.match(
    compressionPreviewUrl('job/1', { side: 'original', token: 'tok en&x' }),
    /\/compression\/jobs\/job%2F1\/original\?token=tok%20en%26x$/,
  )
  assert.match(compressionPreviewUrl('job-1', { side: 'output', token: 't' }), /\/compression\/jobs\/job-1\/output\?token=t$/)
  const built = compressionPreviewUrl('job-1', { side: 'original', token: 'scoped-preview-token' })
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
  assert.match(html, /1\.0 MB/)
  assert.match(html, /716\.8 KB/)
  assert.match(html, /Save /)
  assert.match(html, /307\.2 KB \(30%\)/)
  assert.match(html, /<time dateTime="2030-01-10T12:00:00\.000Z"/)
  assert.doesNotMatch(html, /compression-review__summary|compression-review__badge/)
  assert.match(html, /Keeping the original discards the compressed copy/)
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

test('video review labels formats and savings', () => {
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
  assert.match(html, /50\.0 MB \(50%\)/)
})

test('review modules do not access browser storage or bearer credentials', async () => {
  const settings = new URL('../src/modules/settings/', here)
  const files = (await readdir(settings)).filter((name) => /^compression-review(?:-.*)?\.tsx?$/.test(name))
  assert.ok(files.includes('compression-review.tsx'))
  for (const file of files) {
    const source = await readFile(new URL(file, settings), 'utf8')
    assert.doesNotMatch(source, /localStorage|sessionStorage|authorization|bearer|access_token/i, file)
  }
})

test('stylesheet is scoped to the review dialog and keeps both previews side by side on mobile', async () => {
  const css = await readFile(cssPath, 'utf8')
  assert.match(css, /\.compression-review-dialog\[open\]/)
  assert.match(css, /\.compression-review__grid/)
  assert.match(css, /grid-template-columns: repeat\(2, minmax\(0, 1fr\)\)/)
  assert.match(css, /@media \(max-width: 490px\)/)
  assert.doesNotMatch(css, /grid-template-columns:\s*minmax\(0,\s*1fr\)/)
  assert.match(css, /background:\s*#121212/)
  assert.match(css, /object-fit:\s*contain/)
  assert.match(css, /var\(--surface\)/)
  assert.match(css, /var\(--ink\)/)
  assert.match(css, /var\(--line\)/)
  assert.match(css, /var\(--danger\)/)
  assert.doesNotMatch(css, /(^|\n)\s*(body|html|button|select|input|dialog|\*)\s*[{:,]/)
})
