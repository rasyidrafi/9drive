import { chromium } from 'playwright-core'
import assert from 'node:assert/strict'
import express from 'express'
import { once } from 'node:events'
import { request } from 'node:http'
import { join } from 'node:path'

type Fixture = { name: string; mime: string; body: Buffer }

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

export async function queueFromBrowser(input: {
  origin: string; email: string; password: string; cases: readonly Fixture[]; storageOrigin: string
}) {
  const { origin, email, password, cases, storageOrigin } = input
  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH, headless: true, args: [
    '--renderer-process-limit=1', '--num-raster-threads=1', '--disable-gpu', '--disable-background-networking',
  ] })
  try {
    const page = await browser.newPage({ serviceWorkers: 'block', ignoreHTTPSErrors: true })
    page.setDefaultTimeout(15_000)
    const errors: string[] = []
    let uploads = 0
    page.on('pageerror', error => errors.push(error.name))
    await page.route('**/*', async route => {
      const req = route.request()
      const url = new URL(req.url())
      if (url.origin === storageOrigin) {
        const headers = await req.allHeaders()
        if (headers.authorization || headers.cookie || headers.referer || !url.searchParams.has('X-Amz-Signature')) {
          errors.push('Invalid browser storage request')
          return await route.abort()
        }
        if (req.method() === 'PUT') uploads++
      } else if (url.origin !== origin) return await route.abort()
      await route.continue()
    })
    await page.goto(origin + '/login')
    await page.getByLabel('Email', { exact: true }).fill(email)
    await page.getByLabel('Password', { exact: true }).fill(password)
    const login = page.waitForResponse(res => new URL(res.url()).pathname === '/api/auth/login')
    await page.getByRole('button', { name: 'Login', exact: true }).click()
    assert.equal((await login).status(), 200)
    await page.waitForURL('**/all-files')
    for (const { name, mime, body } of cases) {
      await page.getByRole('button', { name: 'Upload', exact: true }).click()
      const picker = page.getByRole('dialog', { name: 'Upload files' })
      await picker.locator('input[type=file]').setInputFiles({ name, mimeType: mime, buffer: body })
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
    assert.equal(uploads, cases.length)
    assert.deepEqual(errors, [])
  } finally {
    await browser.close()
  }
}
