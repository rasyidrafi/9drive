import { chromium, type Page } from 'playwright-core'
import assert from 'node:assert/strict'
import express from 'express'
import { once } from 'node:events'
import { request } from 'node:http'
import { join } from 'node:path'

type Fixture = { name: string; mime: string; body: Buffer; path?: string }

export async function serveRelease(frontend: string, port: number) {
  const ui = express()
  ui.use('/api', (req, res) => {
    const upstream = request({ hostname: '127.0.0.1', port, path: req.url, method: req.method, headers: req.headers }, response => {
      res.writeHead(response.statusCode ?? 502, response.headers)
      response.pipe(res)
    })
    upstream.on('error', () => res.writeHead(502).end())
    req.pipe(upstream)
  })
  ui.use(express.static(frontend))
  ui.use((_req, res) => res.sendFile(join(frontend, 'index.html')))
  const server = ui.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  return {
    origin: 'http://127.0.0.1:' + address.port,
    close: async () => {
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
    },
  }
}

type BrowserSession = { origin: string; email: string; password: string; storageOrigin: string }

async function withBrowser(input: BrowserSession, action: (page: Page) => Promise<void>) {
  const { origin, email, password, storageOrigin } = input
  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH, headless: true, args: [
    '--renderer-process-limit=1', '--num-raster-threads=1', '--disable-gpu', '--disable-background-networking',
    '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
  ] })
  try {
    const page = await browser.newPage({ serviceWorkers: 'block', ignoreHTTPSErrors: true })
    page.setDefaultTimeout(15_000)
    const errors: string[] = []
    let uploads = 0
    page.on('pageerror', error => errors.push(error.name))
    // WHY: Playwright routing drops the browser's Origin on redirected requests.
    // WHY: Observe passively and check the actual headers at the HTTPS storage fixture.
    page.on('request', req => {
      const url = new URL(req.url())
      if (url.origin === storageOrigin) {
        if (!url.searchParams.has('X-Amz-Signature')) errors.push('Unsigned browser storage request')
        if (req.method() === 'PUT') uploads++
      }
    })
    page.on('response', response => {
      const url = new URL(response.url())
      if (/^https?:$/.test(url.protocol) && url.origin !== origin && url.origin !== storageOrigin) errors.push('Unexpected browser response origin')
    })
    await page.goto(origin + '/login')
    await page.getByLabel('Email', { exact: true }).fill(email)
    await page.getByLabel('Password', { exact: true }).fill(password)
    const login = page.waitForResponse(res => new URL(res.url()).pathname === '/api/auth/login')
    await page.getByRole('button', { name: 'Login', exact: true }).click()
    const loginResponse = await login
    assert.equal(loginResponse.status(), 200, `Fixture login HTTP ${loginResponse.status()}: ${await loginResponse.text()}`)
    await page.waitForURL('**/all-files')
    await action(page)
    assert.deepEqual(errors, [])
    return uploads
  } finally {
    await browser.close()
  }
}

export async function queueFromBrowser(input: BrowserSession & { cases: readonly Fixture[] }) {
  const { cases } = input
  const uploads = await withBrowser(input, async page => {
    for (const { name, mime, body, path } of cases) {
      await page.getByRole('button', { name: 'Upload', exact: true }).click()
      const picker = page.getByRole('dialog', { name: 'Upload files' })
      await picker.locator('input[type=file]').setInputFiles(path ?? { name, mimeType: mime, buffer: body })
      await picker.getByRole('button', { name: 'Upload', exact: true }).click()
      await page.getByRole('button', { name: 'Open ' + name + ' menu', exact: true }).click()
      await page.getByText('Compress', { exact: true }).click()
      const dialog = page.getByRole('dialog', { name: 'Compress file' })
      const queued = page.waitForResponse(res => new URL(res.url()).pathname === '/api/compression/jobs' && res.request().method() === 'POST')
      await dialog.getByRole('button', { name: 'Queue compression', exact: true }).click()
      const response = await queued
      assert.ok(response.ok(), 'browser compression request failed')
      assert.equal((await response.json()).queued, 1, name)
      await dialog.waitFor({ state: 'hidden' })
      console.log('Browser requested compression', name)
    }
  })
  const { s3MultipartPartSize } = await import('../src/modules/uploads/s3-multipart-init.js')
  const expected = cases.reduce((count, { body }) => count + Math.ceil(body.length / s3MultipartPartSize(BigInt(body.length))), 0)
  assert.equal(uploads, expected)
}

type StorageRequest = { key: string; method: string }
type ThumbnailSession = BrowserSession & { requests: StorageRequest[]; batches(): number }

async function visibleCovers(page: Page) {
  for (const [name, width] of [['healthy.png', 384], ['healthy.mp4', 64]] as const) {
    const card = page.locator('article').filter({ has: page.getByText(name, { exact: true }) })
    await card.scrollIntoViewIfNeeded()
    const image = card.locator('.private-thumbnail[data-ready="true"] img')
    await image.waitFor({ state: 'visible' }).catch(async () => {
      const tiles = await card.locator('.private-thumbnail').count()
      assert.fail(`${name} missing in Chromium, tiles=${tiles}`)
    })
    assert.equal(await image.evaluate(element => (element as { naturalWidth: number }).naturalWidth), width)
  }
}

async function previewVideo(page: Page, input: ThumbnailSession) {
  await page.evaluate(`localStorage.setItem('9drive:video:v1:settings:' + encodeURIComponent(JSON.parse(localStorage.getItem('9drive.user')).id),
    JSON.stringify({preference:'bandwidth', muted:true}))`)
  let windows = 0
  page.on('request', request => { if (new URL(request.url()).pathname.includes('/segments/')) windows++ })
  const open = () => page.locator('article').filter({ has: page.getByText('mpeg4.mp4', { exact: true }) }).locator('.folio-open').click()
  const before = input.requests.length
  await open()
  const player = page.locator('.folio-video-native')
  await player.waitFor({ state: 'visible' })
  await page.waitForFunction(`document.querySelector('.folio-video-native')?.readyState >= 2`)
  await page.evaluate(`(async () => {
    const video = document.querySelector('.folio-video-native')
    video.muted = true
    await video.play()
    video.currentTime = 16
  })()`)
  await page.waitForFunction(`(() => {
    const video = document.querySelector('.folio-video-native')
    return video && !video.seeking && video.currentTime > 16.05 && video.videoWidth === 320
  })()`)
  await page.waitForFunction(`document.querySelector('.folio-video-native')?.poster.startsWith('blob:')`)
  await page.waitForFunction(`document.querySelector('.folio-video-native track[kind=metadata]')?.track?.cues?.length === 4`)
  const playback = input.requests.slice(before).filter(r => r.key.startsWith('.9drive-private/processing/'))
  assert.ok(windows >= 2, 'playback and seek must request bounded grants')
  assert.ok(playback.some(r => r.key.includes('segment-0005.m4s/')))
  assert.ok(playback.some(r => r.key.includes('init.mp4/')))
  assert.equal(playback.filter(r => r.method === 'HEAD').length, 0)
  assert.equal(playback.filter(r => /\.(?:m3u8|vtt)\//.test(r.key)).length, 0)
  assert.equal(playback.filter(r => r.key.includes('/poster.webp/')).length, 1)
  assert.equal(playback.filter(r => r.key.includes('/storyboard.webp/')).length, 1)
  await page.getByRole('button', { name: 'Close preview', exact: true }).click()
  await player.waitFor({ state: 'detached' })
  const reopen = input.requests.length
  await open()
  await page.waitForFunction(`(() => {
    const video = document.querySelector('.folio-video-native')
    return video?.readyState >= 2 && video.poster.startsWith('blob:') && video.querySelector('track[kind=metadata]')
  })()`)
  assert.equal(input.requests.slice(reopen).filter(r => r.key.includes('/poster.webp/')).length, 0)
  console.log('Chrome played and sought HLS with no playlist, VTT or media HEAD, and reused the selected poster')
}

export async function verifyBrowserThumbnails(input: ThumbnailSession) {
  const uploads = await withBrowser(input, async page => {
    await visibleCovers(page)
    const before = input.requests.length
    const batches = input.batches()
    await page.reload({ waitUntil: 'domcontentloaded' })
    await visibleCovers(page)
    const repeats = input.requests.slice(before).filter(r => r.key.startsWith('.9drive-private/thumb/') || r.key.includes('/thumbnail.webp/'))
    assert.ok(input.batches() > batches, 'reload did not reauthorize')
    assert.equal(repeats.filter(r => r.method === 'GET').length, 0, 'reload downloaded a cached thumbnail')
    assert.equal(repeats.filter(r => r.method === 'HEAD').length, 0, 'reload issued a thumbnail HEAD')
    console.log('Chromium displayed primary thumbnails with zero S3 GET/HEAD on reauthorized refresh')
    await previewVideo(page, input)
  })
  assert.equal(uploads, 0)
}
