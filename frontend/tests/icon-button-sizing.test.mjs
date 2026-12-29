import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { GalleryTools } from '../src/modules/gallery/gallery-tools.tsx'

test('gallery metadata uses the shared square icon control and retains its toggle state', () => {
  const html = renderToStaticMarkup(createElement(GalleryTools, {
    tab: 'All', chooseTab() {}, activeTabRef: { current: null },
    feed: { files: [{}], loading: false, hasMore: false }, slots: 0,
    options: { sort: 'name', changeSort() {}, mode: 'large', setMode() {}, metadata: true, toggleMetadata() {} },
  }))
  assert.match(html, /<button[^>]*class="[^"]*size-10[^\"]*gallery-sort[^\"]*shrink-0[^\"]*"[^>]*aria-label="Show metadata"[^>]*aria-pressed="true"/)
})

test('public preview zoom controls have equal fixed dimensions', () => {
  const page = readFileSync(new URL('../src/pages/PublicFilePage.tsx', import.meta.url), 'utf8')
  const css = readFileSync(new URL('../src/pages/folio-public-file.css', import.meta.url), 'utf8')
  assert.equal((page.match(/className="folio-public-zoom"/g) ?? []).length, 2)
  assert.match(css, /\.folio-public-image-tools \.folio-public-zoom\s*\{[^}]*width:\s*28px;[^}]*height:\s*28px;/)
})

test('compact media viewer toolbar controls remain square', () => {
  const css = readFileSync(new URL('../src/components/drive/media-viewer.css', import.meta.url), 'utf8')
  const mobileRules = css.match(/@media \(max-width: 600px\) \{([\s\S]*?)^\}/m)?.[1] ?? ''
  assert.match(mobileRules, /:is\(\.media-tools, \.media-tools-group\) > button\s*\{\s*width:\s*30px;\s*height:\s*30px;\s*\}/)
})
