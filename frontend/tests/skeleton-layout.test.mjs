import assert from 'node:assert/strict'
import { afterAll, beforeAll, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createServer } from 'vite'
import { timelineMetrics } from '../src/lib/gallery-virtualization.ts'

let vite
beforeAll(async () => {
  vite = await createServer({
    configFile: false, envFile: false,
    resolve: { alias: { '@': fileURLToPath(new URL('../src', import.meta.url)) } },
    server: { middlewareMode: true, hmr: false, watch: null }, optimizeDeps: { noDiscovery: true },
  })
})
afterAll(() => vite.close())
const render = (component, props) => renderToStaticMarkup(createElement(component, props))

test('drive loading and loaded grids use the same density, thumbnail and metadata slots', async () => {
  const { DriveSkeleton } = await vite.ssrLoadModule('/src/components/drive/DriveSkeleton.tsx')
  const { FileGrid } = await vite.ssrLoadModule('/src/components/drive/FileGrid.tsx')
  const { FolderGrid } = await vite.ssrLoadModule('/src/components/drive/FolderGrid.tsx')
  const slots = html => html.match(/folio-(?:folders|files|list|item|open|folder-art|thumb|details|name|type|shortcuts|more)\b|data-scale="\w+"/g)
  for (const scale of ['xs', 'sm', 'md', 'lg']) {
    const file = { id: '1', name: 'photo.jpg', mimeType: 'image/jpeg', date: 'Today' }
    const props = { scale, label: 'Loading', count: 1 }
    const folder = render(DriveSkeleton, { ...props, folders: true })
    assert.deepEqual(slots(folder), slots(render(FolderGrid, { sizeScale: scale, items: [{ id: '1', name: 'Folder', updated: 'Today', color: 'green' }] })))
    for (const list of [false, true]) {
      const placeholder = render(DriveSkeleton, { ...props, list })
      const result = render(FileGrid, { sizeScale: scale, files: [file], onFileContextMenu() {},
        listMeta: list ? () => 'Today' : undefined, shortcuts: list ? () => createElement('span', { className: 'folio-shortcuts' }) : undefined })
      assert.deepEqual(slots(placeholder), slots(result))
      assert.doesNotMatch(placeholder, /<button|<input/)
      assert.equal(placeholder.match(/role="status"/g).length, 1)
    }
  }
})

test('gallery placeholder CSS uses measured timeline geometry at mobile and desktop widths', async () => {
  const { galleryGeometry } = await vite.ssrLoadModule('/src/components/gallery/gallery-geometry.ts')
  for (const width of [320, 390, 540, 541, 760, 761, 960, 1024, 1440]) {
    for (const compact of [false, true]) {
      const metrics = timelineMetrics({ width: width * .9 - (width > 760 ? 205 : 0), viewportWidth: width, compact })
      const css = galleryGeometry(metrics)
      assert.equal(css['--gallery-columns'], metrics.columns)
      assert.equal(css['--gallery-tile-height'], `${metrics.tileHeight}px`)
      assert.equal(css['--gallery-name-height'], `${metrics.nameHeight}px`)
      assert.equal(css['--gallery-column-gap'], `${metrics.columnGap}px`)
    }
  }
})

test('existing library and compression rows group placeholder text with shared line spacing', async () => {
  const { ProcessingLoading } = await vite.ssrLoadModule('/src/modules/settings/media-settings-parts.tsx')
  const { CompressionPolicySkeleton } = await vite.ssrLoadModule('/src/modules/settings/compression-policy-panel.tsx')
  const thumbnails = JSDOM.fragment(render(ProcessingLoading))
  const compression = JSDOM.fragment(render(CompressionPolicySkeleton))
  assert.equal(thumbnails.querySelectorAll('.thumbnail-backfill .skeleton-text > .skeleton-bone').length, 2)
  for (const row of compression.querySelectorAll('.compression-policy-skeleton-row')) {
    assert.equal(row.querySelectorAll('.skeleton-text > .skeleton-bone').length, 2)
  }
})
