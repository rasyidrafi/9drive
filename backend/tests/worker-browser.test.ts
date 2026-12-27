import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { access } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import express from 'express'
import type { Page } from '../../frontend/node_modules/playwright-core/types/types.js'

const databaseUrl = process.env.COMPRESSION_TEST_DATABASE_URL
const frontend = resolve(process.cwd(), '../frontend')
const dist = resolve(frontend, 'dist')

test('owner and administrator manage processing workers through the browser', {
  skip: !databaseUrl && 'set COMPRESSION_TEST_DATABASE_URL to isolated migrated compression_verify',
  timeout: 120_000,
}, async t => {
  const db = new URL(databaseUrl!)
  assert.equal(db.hostname, '127.0.0.1')
  assert.equal(db.pathname, '/compression_verify')
  await access(resolve(dist, 'index.html'))

  const serverApp = express()
  const server = serverApp.listen(0, '127.0.0.1')
  t.after(() => { server.closeAllConnections(); server.close() })
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const origin = `http://127.0.0.1:${address.port}`
  Object.assign(process.env, {
    DATABASE_URL: db.href, FRONTEND_URL: origin, JWT_ACCESS_SECRET: randomUUID(),
    TOKEN_ENCRYPTION_KEY: randomUUID(), AI_ENABLED: 'false',
  })
  const { prisma } = await import('../src/config/prisma.js')
  const { app } = await import('../src/app.js')
  const { hashPassword } = await import('../src/utils/password.js')
  serverApp.use('/api', app)
  serverApp.use(express.static(dist))
  serverApp.use((_req, res) => { res.sendFile(resolve(dist, 'index.html')) })

  const ids = [randomUUID(), randomUUID()]
  t.after(async () => {
    await prisma.user.deleteMany({ where: { id: { in: ids } } })
    await prisma.$disconnect()
  })
  const password = randomUUID()
  const passwordHash = await hashPassword(password)
  const users = [
    { id: ids[0]!, name: 'Browser owner', role: 'user', email: `${ids[0]}@example.invalid` },
    { id: ids[1]!, name: 'Browser admin', role: 'admin', email: `${ids[1]}@example.invalid` },
  ]
  for (const user of users) await prisma.user.create({ data: { ...user, passwordHash } })

  const requireFrontend = createRequire(resolve(frontend, 'package.json'))
  const { chromium } = requireFrontend('playwright-core') as typeof import('../../frontend/node_modules/playwright-core')
  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', headless: true,
    args: ['--single-process', '--no-zygote', '--disable-gpu', '--disable-software-rasterizer', '--disable-dev-shm-usage'] })
  t.after(async () => { await browser.close() })

  async function exercise(page: Page, user: typeof users[number]) {
    await page.goto(`${origin}/login`)
    await page.getByLabel('Email').fill(user.email)
    await page.getByLabel('Password').fill(password)
    await page.getByRole('button', { name: 'Login' }).click()
    await page.waitForURL('**/all-files')
    await page.goto(`${origin}/settings#workers`)
    await page.getByRole('heading', { name: 'Processing routing' }).waitFor()
    const workerName = `Browser worker ${user.role} ${user.id}`
    await page.getByRole('button', { name: 'Register worker' }).click()
    const dialog = page.getByRole('dialog', { name: 'Register processing worker' })
    await dialog.getByLabel('Worker name').fill(workerName)
    await dialog.getByRole('checkbox', { name: /Image renditions/ }).check()
    await dialog.getByRole('checkbox', { name: /Trust this worker/ }).check()
    await dialog.getByRole('button', { name: 'Register worker' }).click()
    await page.getByRole('button', { name: 'Done' }).click()
    await page.getByText(workerName, { exact: true }).waitFor()
    await page.getByLabel('Image renditions routing').selectOption('external-only')
    const saved = page.waitForResponse(response => response.url() === `${origin}/api/${user.role === 'admin' ? 'system' : 'me'}/workers/processing/routing` && response.request().method() === 'PATCH')
    await page.getByRole('button', { name: 'Save routing' }).click()
    assert.equal((await saved).status(), 200)
    await page.reload()
    await page.getByText(workerName, { exact: true }).waitFor()
    assert.equal(await page.getByLabel('Image renditions routing').inputValue(), 'external-only')
    const policy = await prisma.workerPolicy.findUniqueOrThrow({ where: { userId: user.id } })
    assert.deepEqual(JSON.parse(policy.routing)['image.rendition'], { mode: 'external-only' })
    const worker = await prisma.registeredWorker.findFirst({ where: { userId: user.id, name: workerName } })
    assert.ok(worker)
    for (const kind of ['thumbnails', 'compression']) {
      await page.goto(`${origin}/settings#workers-${kind}`)
      await page.getByRole('button', { name: 'Register worker', exact: true }).click()
      const form = page.getByRole('dialog', { name: kind === 'thumbnails' ? 'Register external worker' : 'Register compression worker' })
      const name = `${kind} ${user.role}`
      await form.getByLabel('Worker name').fill(name)
      await form.getByRole('checkbox').first().check()
      await form.getByRole('checkbox', { name: /I trust this worker/ }).check()
      await form.getByRole('button', { name: kind === 'thumbnails' ? 'Approve and register' : 'Register worker' }).click()
      await page.getByRole('button', { name: 'Done' }).click()
      assert.ok(await prisma.registeredWorker.findFirst({ where: { userId: user.id, name } }))
    }
  }

  for (const user of users) {
    const context = await browser.newContext()
    context.setDefaultTimeout(8000)
    try {
      await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort())
      await exercise(await context.newPage(), user)
    } finally {
      await context.close()
    }
  }
})
