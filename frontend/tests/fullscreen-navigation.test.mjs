import assert from 'node:assert/strict'
import { test } from 'bun:test'
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'

function findChromium() {
  for (const path of ['../package.json', '../../e2e/package.json', '../../backend/package.json']) {
    const require = createRequire(new URL(path, import.meta.url))
    try {
      return require('playwright-core').chromium
    } catch (error) {
      if (error.code !== 'MODULE_NOT_FOUND') throw error
    }
  }
}

const chromium = findChromium()
const executablePath = chromium && [process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
  Bun.which('google-chrome'), Bun.which('chromium'), Bun.which('chromium-browser'), chromium.executablePath(),
].find(path => path && existsSync(path))

test.skipIf(!executablePath)('fullscreen arrows accept the first click or tap while fading but not after hiding', async () => {
  const css = await Bun.file(new URL('../src/components/drive/media-viewer.css', import.meta.url)).text()
  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', headless: true, args: ['--no-sandbox'] })
  try {
    for (const mode of ['player', 'header']) for (const touch of [false, true]) {
      const page = await browser.newPage({ viewport: { width: 850, height: 600 }, hasTouch: touch, isMobile: touch })
      await page.setContent(`<!doctype html><meta name="viewport" content="width=device-width"><style>${css}</style><dialog class="media-viewer" open><div class="media-player-host"><header><button id="full">Fullscreen</button></header><div class="media-stage"><div class="folio-video-media"><div class="video-controls-content" data-visible></div><div style="position:absolute;inset:0;z-index:30" id="gesture-surface"></div></div></div><button class="media-prev">Previous item</button><button class="media-next">Next item</button></div></dialog>`)
      await page.evaluate(mode => {
        const host = document.querySelector('.media-player-host')
        document.querySelector('#full').onclick = () => (mode === 'player' ? host : document.documentElement).requestFullscreen()
        document.documentElement.dataset.moves = '0'
        for (const button of document.querySelectorAll('.media-next,.media-prev')) {
          button.onclick = () => {
            document.documentElement.dataset.moves = String(Number(document.documentElement.dataset.moves) + (button.matches('.media-next') ? 1 : -1))
          }
        }
      }, mode)
      const tap = (x, y) => touch ? page.touchscreen.tap(x, y) : page.mouse.click(x, y)
      await page.locator('#full').click()
      await page.waitForFunction(() => document.fullscreenElement !== null)
      await page.waitForFunction(() => getComputedStyle(document.querySelector('.media-next')).opacity === '1')
      const next = await page.locator('.media-next').boundingBox()
      const prev = await page.locator('.media-prev').boundingBox()
      assert.ok(next && prev)
      const position = { x: next.x + next.width / 2, y: next.y + next.height / 2 }
      const fading = await page.evaluate(({ x, y }) => {
        document.querySelector('.video-controls-content').removeAttribute('data-visible')
        const arrow = document.querySelector('.media-next')
        return { opacity: Number(getComputedStyle(arrow).opacity), hit: document.elementFromPoint(x, y)?.closest('button')?.className }
      }, position)
      assert.ok(fading.opacity > 0, 'the next arrow was still visible at the start of the click')
      assert.equal(fading.hit, 'media-next', `${mode} fullscreen (${touch ? 'touch' : 'mouse'}): a visible fading arrow must be the hit target`)
      await tap(position.x, position.y)
      assert.equal(await page.locator('html').getAttribute('data-moves'), '1', 'one click advances exactly once')
      await page.waitForFunction(() => getComputedStyle(document.querySelector('.media-next')).visibility === 'hidden')
      await tap(position.x, position.y)
      assert.equal(await page.locator('html').getAttribute('data-moves'), '1', 'a hidden arrow does not intercept clicks')
      await page.evaluate(() => document.querySelector('.video-controls-content').setAttribute('data-visible', ''))
      await page.waitForFunction(() => getComputedStyle(document.querySelector('.media-prev')).opacity === '1')
      await tap(prev.x + prev.width / 2, prev.y + prev.height / 2)
      assert.equal(await page.locator('html').getAttribute('data-moves'), '0', 'one click on Previous navigates back')
      await page.close()
    }
  } finally { await browser.close() }
}, 15_000)
