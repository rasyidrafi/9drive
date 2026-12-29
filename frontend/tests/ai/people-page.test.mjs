import assert from 'node:assert/strict'
import { test } from 'bun:test'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'

// Bundle the page with its controls/thumbnail/api graph. The API layer is
// replaced by an in-memory stub so bundling stays deterministic offline, then
// the page source itself is checked for the contract it must keep without
// mounting the component.
const entry = 'people-page-test-entry'
const stub = `
export const PEOPLE_PAGE_SIZE = 40
export const root = '/system/ai/people'
export function personLabel(p) { return p.name?.trim() ? p.name.trim() : 'Unnamed person' }
export function faceDateLabel() { return null }
export function groupFacesByFile(faces) { const m = new Map(); for (const f of faces) { if (!m.has(f.fileId)) m.set(f.fileId, { fileId: f.fileId, faces: [] }); m.get(f.fileId).faces.push(f) } return [...m.values()] }
export function uniqueFileIds(faces) { return groupFacesByFile(faces).map((g) => g.fileId) }
export function toggleFaceSelection(s, id) { const n = new Set(s); if (n.delete(id)) return n; n.add(id); return n }
export function pruneFaceSelection(s, faces) { const loaded = new Set(faces.map((f) => f.id)); return new Set([...s].filter((id) => loaded.has(id))) }
export function selectedFaces(faces, s) { return faces.filter((f) => s.has(f.id)) }
export function clampOffset({ total, offset, limit = 40 }) { if (!Number.isFinite(total) || total <= 0) return 0; const last = Math.floor((total - 1) / limit) * limit; return Math.min(Math.max(0, Math.floor(offset) || 0), last) }
export function isStaleError(e) { return !!e && e.status === 409 }
export function isPeopleAccessDenied(e) { return !!e && [401, 403].includes(e.status) }
export function isPeopleUnavailable(e) { return isPeopleAccessDenied(e) || e?.status === 404 }
export function errorStatus(e) { return e && typeof e.status === 'number' ? e.status : null }
export const peopleApi = {
  async getStatus() { throw Object.assign(new Error('People unavailable'), { status: 404 }) },
  async listPeople() { return { items: [], total: 0, revision: 0 } },
  async listProfiles() { return [] },
  async previewLink({ revision }) { return { revision, sourceFiles: 0, targetFiles: 0, overlap: 0, uniqueFiles: 0, conflict: false } },
  async searchDetached() { return { items: [], total: 0, revision: 0 } },
  async listFaces() { return { items: [], total: 0, revision: 0, person: null } },
  async postAction({ revision }) { return { revision: revision + 1 } },
  async setPolicy({ revision }) { return { revision: revision + 1 } },
  async reset({ revision }) { return { revision: revision + 1 } },
  async retry({ revision }) { return { revision: revision + 1 } },
}
export function faceThumbnailPath({ id }) { return root + '/faces/' + encodeURIComponent(id) + '/thumbnail' }
export function listPeople(options) { return peopleApi.listPeople(options) }
export function listFaces(options) { return peopleApi.listFaces(options) }
export function getPeopleStatus(options) { return peopleApi.getStatus(options) }
export function postPeopleAction(options) { return peopleApi.postAction(options) }
`
const pagePath = fileURLToPath(new URL('../../src/modules/ai/people/page.tsx', import.meta.url))
const collectionsPath = fileURLToPath(new URL('../../src/modules/ai/people/people-collections.ts', import.meta.url))
const bundle = await build({
  configFile: false,
  envFile: false,
  logLevel: 'warn',
  resolve: { alias: { '@': fileURLToPath(new URL('../../src', import.meta.url)) } },
  plugins: [{
    name: entry,
    resolveId(id, importer) {
      if (id === entry) return `\0${entry}`
      if (importer && /people[\\/][^\\/]+\.tsx?$/.test(importer) && id === './api') return `\0people-api-stub`
      return null
    },
    load(id) {
      if (id === `\0${entry}`) return `export { default } from '${pagePath}'`
      if (id === `\0people-api-stub`) return stub
      return null
    },
  }],
  build: { write: false, lib: { entry, formats: ['es'], fileName: entry }, rollupOptions: { input: entry, output: { codeSplitting: false } } },
})
const output = Array.isArray(bundle) ? bundle[0].output : bundle.output
const PeoplePage = (await import(`data:text/javascript;base64,${Buffer.from(output.find((item) => item.type === 'chunk').code).toString('base64')}`)).default
const source = await readFile(pagePath, 'utf8')
const collections = await readFile(collectionsPath, 'utf8')

test('people page bundles offline and default-exports the component', () => {
  assert.equal(typeof PeoplePage, 'function')
  assert.match(source, /export default function PeoplePage\(\)/)
})

test('people page keeps the sibling controls contract and revision-safe writes', () => {
  assert.match(source, /import \{ FaceSelectionBar, PeopleViewContent \} from '\.\/people-face-parts'/)
  assert.match(source, /<AlbumHeader person=\{detailPerson\} revision=\{data\.faces\.data\?\.revision \?\? null\} run=\{run\} busy=\{controlsBusy\}/)
  assert.match(source, /<AlbumViewer\b[^>]*data=\{data\} person=\{person\}/)
  assert.match(source, /<FaceSelectionBar data=\{data\} person=\{detailPerson\} run=\{run\} busy=\{busy\}/)
  assert.match(source, /peopleApi\.postAction\(\{ revision, action, signal \}\)/)
  assert.match(source, /isStaleError\(error\)/)
  assert.match(source, /listRevision: currentPage\?\.revision/)
})

test('people page covers grid, search, hidden, review, unassigned, detail and viewer states', () => {
  for (const needle of [
    'Search people by name', 'Hidden people', 'Review', 'Unassigned',
    'preview-token', 'PhotoViewer', 'Faces in this photo', 'Back to people',
  ]) assert.ok(source.includes(needle), `missing: ${needle}`)
  assert.match(source, /if \(data.selection.selectedIds.size\) data.selection.toggleFace\(face.id\)\s+else data.viewer.openPhoto\(face.fileId\)/)
  assert.ok(source.includes('FetchedFileInfo'))
})

test('ignored is a URL-backed face view with an explicit fourth tab', () => {
  assert.match(source, /PeopleViewButton value="ignored" label="Ignored" active=\{nav\.view === 'ignored'\}/)
  assert.match(collections, /tab === 'review' \|\| tab === 'unassigned' \|\| tab === 'ignored'/)
  assert.match(collections, /const setView = \(next: MainView\) => updateUrl/)
  assert.match(collections, /const scope = JSON\.stringify\(\[nav\.view, nav\.identityId, nav\.detailPersonId, nav\.profileId/)
})
