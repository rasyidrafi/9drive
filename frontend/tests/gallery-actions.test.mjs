import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, rmSync } from 'node:fs'
import { afterAll, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'

// Bundle the real component to resolve the @ alias, CSS and import.meta.env
// without a server or DOM. `react` and `react-dom` stay external so Node
// loads react-dom/server natively — bundling its browser build would keep a
// MessageChannel-based scheduler alive and hang the test runner.
const entry = 'gallery-actions-test-entry'
const bundleDir = fileURLToPath(new URL('.gallery-actions-test-bundle', import.meta.url))
rmSync(bundleDir, { recursive: true, force: true })
mkdirSync(bundleDir, { recursive: true })
afterAll(() => rmSync(bundleDir, { recursive: true, force: true }))

const bundle = await build({
  configFile: false,
  envFile: false,
  logLevel: 'warn',
  resolve: { alias: { '@': fileURLToPath(new URL('../src', import.meta.url)) } },
  plugins: [{
    name: entry,
    resolveId: (id) => id === entry ? `\0${entry}` : null,
    load: (id) => id === `\0${entry}`
      ? `export * from '@/components/gallery/GalleryActions'; export * from '@/components/gallery/gallery-actions-model'`
      : null,
  }],
  build: {
    write: true,
    outDir: bundleDir,
    emptyOutDir: true,
    ssr: true,
    rollupOptions: {
      input: entry,
      external: ['react', 'react-dom', 'react-dom/server', 'react-dom/server.edge'],
    },
    lib: { entry, formats: ['es'], fileName: entry },
  },
})
const output = Array.isArray(bundle) ? bundle[0].output : bundle.output
const bundleFile = fileURLToPath(new URL(`${output.find((item) => item.type === 'chunk').fileName}`, `file://${bundleDir}/`))
const { GalleryActions, galleryActionFileIds, nextStarredValue, normalizeAlbumName, galleryAlbumPath, galleryAlbumFilesPath, galleryAlbumLabel, MAX_GALLERY_ACTION_SELECTION } =
  await import(bundleFile)
const { createElement } = await import('react')
const { renderToString } = await import('react-dom/server')

const here = new URL('../src/components/gallery/', import.meta.url)
const read = (name) => readFileSync(fileURLToPath(new URL(name, here)), 'utf8')
const file = (id, starred) => ({ id: String(id), name: `${id}.jpg`, mimeType: 'image/jpeg', createdAt: '2026-01-01T12:00:00Z', ...(starred === undefined ? {} : { starred }) })
const noop = () => {}
const render = (props) => renderToString(createElement(GalleryActions, { selected: [], onAlbumChange: noop, onClear: noop, onRefresh: noop, ...props }))

test('selection ids are deduped and clamped to the 100-item batch limit', () => {
  const many = Array.from({ length: 105 }, (_, index) => file(index + 1))
  many.push(file(1), file(''))
  const ids = galleryActionFileIds(many)
  assert.equal(MAX_GALLERY_ACTION_SELECTION, 100)
  assert.equal(ids.length, 100)
  assert.deepEqual(ids.slice(0, 3), ['1', '2', '3'])
  assert.deepEqual(galleryActionFileIds([file(1), file(1), file(2)]), ['1', '2'])
  assert.deepEqual(galleryActionFileIds([]), [])
})

test('favorite toggles from the whole selection: mixed becomes favorited', () => {
  assert.equal(nextStarredValue([]), true)
  assert.equal(nextStarredValue([file(1)]), true)
  assert.equal(nextStarredValue([file(1, false)]), true)
  assert.equal(nextStarredValue([file(1, true), file(2, false)]), true)
  assert.equal(nextStarredValue([file(1, true), file(2, true)]), false)
})

test('album helpers trim names, encode ids and label counts', () => {
  assert.equal(normalizeAlbumName('  Trip  '), 'Trip')
  assert.equal(galleryAlbumPath('a/b c'), '/library/albums/a%2Fb%20c')
  assert.equal(galleryAlbumFilesPath('a1'), '/library/albums/a1/files')
  assert.equal(galleryAlbumLabel({ id: 'a1', name: 'Trip', count: 3 }), 'Trip (3)')
})

test('renders the album filter and create without bulk controls when nothing is selected', () => {
  const html = render({})
  assert.match(html, /All albums/)
  assert.match(html, /New album/)
  assert.match(html, /Filter by album/)
  assert.doesNotMatch(html, /Favorite|Move to trash|Add to album/)
  assert.doesNotMatch(html, /Rename album|Delete album/)
})

test('renders bulk favorite, album and trash controls for a mixed selection', () => {
  const html = render({ selected: [file(1, true), file(2, false)] })
  assert.match(html, /Favorite/)
  assert.match(html, /aria-pressed="false"/)
  assert.match(html, /<select[^>]*aria-label="Album for selected items"[^>]*class="folio-dropdown[^>]*data-variant="sm"/)
  assert.match(html, /Add to album/)
  assert.match(html, /Remove from album/)
  assert.match(html, /Move to trash/)
})

test('a fully starred selection offers Unfavorite with aria-pressed', () => {
  const html = render({ selected: [file(1, true), file(2, true)] })
  assert.match(html, /Unfavorite/)
  assert.match(html, /aria-pressed="true"/)
})

test('rename and delete are offered only for the filtered album', () => {
  const html = render({ albumId: 'a1' })
  assert.match(html, /Rename album/)
  assert.match(html, /Delete album/)
  assert.match(html, /aria-pressed="false"[^>]*>.*All albums/)
  assert.match(render({}), /aria-pressed="true"[^>]*>.*All albums/)
})

test('wiring uses the library, stars and existing batch trash endpoints via apiFetch', () => {
  const source = read('GalleryActions.tsx')
  const requests = read('gallery-actions-albums.ts') + read('gallery-actions-selection.ts')
  for (const text of [`'/library/albums'`, `'/library/stars'`, `'/files/batch'`, 'method: \'DELETE\'', 'method: \'PATCH\'', 'method: \'POST\'']) {
    assert.ok(requests.includes(text), `expected ${text} in gallery action requests`)
  }
  assert.ok(read('gallery-actions-model.ts').includes('encodeURIComponent'))
  assert.match(source, /export function GalleryActions/)
  assert.match(source, /onAlbumChange/)
  assert.match(source, /onClear/)
  assert.match(source, /onRefresh/)
})

test('gallery workspace CSS stays scoped and uses Folio tokens', () => {
  const css = read('gallery-actions.css')
  assert.match(css, /\.gallery-actions-group\s*\{/)
  assert.doesNotMatch(css, /(^|\n)\s*(body|html|button|select|input|dialog|\*)\s*[{:,]/)
  assert.match(css, /var\(--inset\)/)
  assert.match(css, /var\(--ink\)/)
  assert.match(css, /@media \(max-width: 760px\)/)
})
