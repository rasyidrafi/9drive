import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { afterAll, beforeAll, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createServer } from 'vite'
import {
  compressionJobRequest,
  compressionModeNotice,
  compressionPolicySummary,
  compressionTargetCopy,
  formatCompressionQueueResult,
  isCompressibleMime,
  loadCompressionPolicy,
  parseCompressionPolicy,
  parseCompressionQueueResult,
  queueCompressionJobs,
} from '../src/components/drive/compression.ts'

const read = (path) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8')
const dialogSource = read('../src/components/drive/CompressionDialog.tsx')
const pageSource = read('../src/pages/AllFilesPage.tsx')
const menuSource = read('../src/modules/files/browser-menus.tsx')
const collectionSource = read('../src/modules/files/browser-collection.tsx')
const compressionSource = read('../src/modules/files/browser-compression.tsx')
const ruleSource = read('../src/components/drive/compression.ts')

let vite
beforeAll(async () => {
  vite = await createServer({
    configFile: false, envFile: false,
    resolve: { alias: { '@': fileURLToPath(new URL('../src', import.meta.url)) } },
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  })
})
afterAll(() => vite?.close())

const policy = (overrides = {}) => ({ automatic: false, imageMiB: 5, videoMiB: 100, mode: 'review', ...overrides })
const noop = () => {}

test('only image and video MIME types expose an individual compression action', () => {
  for (const mime of ['image/tiff', 'image/bmp', 'video/x-matroska', 'video/x-msvideo', 'image/jpeg', 'image/heic', 'image/gif', 'video/mp4', ' VIDEO/QUICKTIME ', 'image/png; charset=binary']) {
    assert.equal(isCompressibleMime(mime), true, mime)
  }
  for (const mime of ['image/svg+xml', 'image/', 'video/', 'application/pdf', 'text/plain', 'audio/mpeg', 'image', 'images/png', '', undefined, null]) {
    assert.equal(isCompressibleMime(mime), false, String(mime))
  }
})

test('job requests target one file, a selection or a folder and snapshot the shown policy mode', () => {
  assert.deepEqual(
    compressionJobRequest({ kind: 'file', name: 'photo.jpg', fileIds: ['photo'] }, 'review'),
    { fileIds: ['photo'], folderIds: [], expectedMode: 'review' },
  )
  assert.deepEqual(
    compressionJobRequest({ kind: 'files', fileIds: ['b', '', 'a', 'b', 'c'] }, 'replace'),
    { fileIds: ['b', 'a', 'c'], folderIds: [], expectedMode: 'replace' },
  )
  assert.deepEqual(
    compressionJobRequest({ kind: 'folder', name: 'Trip', folderIds: ['trip', 'child', 'trip'] }, 'replace'),
    { fileIds: [], folderIds: ['trip', 'child'], expectedMode: 'replace' },
  )
  assert.throws(() => compressionJobRequest({ kind: 'files', fileIds: [] }, 'review'), /Select a file/)
  assert.throws(() => compressionJobRequest({ kind: 'folder', name: 'Trip', folderIds: [] }, 'review'), /Select a folder/)
  assert.throws(() => compressionJobRequest({ kind: 'files', fileIds: ['a'] }, 'automatic'), /mode is unavailable/)
})

test('policy loading reads /compression without cache and returns the confirmed snapshot', async () => {
  const calls = []
  const signal = new AbortController().signal
  const result = await loadCompressionPolicy(async (path, options) => {
    calls.push([path, options])
    return { policy: policy({ automatic: true, mode: 'replace', imageMiB: 7.5 }), jobs: [], workers: [], nextCursor: null, savedBytes: '0' }
  }, signal)
  assert.deepEqual(result, { automatic: true, imageMiB: 7.5, videoMiB: 100, mode: 'replace' })
  assert.equal(calls.length, 1)
  assert.equal(calls[0][0], '/compression')
  assert.equal(calls[0][1].signal, signal)
  assert.equal(calls[0][1].cache, 'no-store')
  await assert.rejects(() => loadCompressionPolicy(async () => ({ policy: { mode: 'auto' } }), signal), /settings are unavailable/)
})

test('queueing posts the deduped target with the exact expectedMode from the shown policy', async () => {
  const calls = []
  const fetchJson = async (path, options) => {
    calls.push([path, options])
    return { queued: 2, skipped: 1 }
  }
  const folderResult = await queueCompressionJobs(fetchJson, { target: { kind: 'folder', name: 'Trip', folderIds: ['trip', 'trip'] }, mode: 'replace' })
  assert.deepEqual(folderResult, { queued: 2, skipped: 1 })
  assert.equal(calls[0][0], '/compression/jobs')
  assert.equal(calls[0][1].method, 'POST')
  assert.deepEqual(JSON.parse(calls[0][1].body), { fileIds: [], folderIds: ['trip'], expectedMode: 'replace' })

  await queueCompressionJobs(fetchJson, { target: { kind: 'files', fileIds: ['a', 'b', 'a'] }, mode: 'review' })
  assert.deepEqual(JSON.parse(calls[1][1].body), { fileIds: ['a', 'b'], folderIds: [], expectedMode: 'review' })
  await assert.rejects(() => queueCompressionJobs(async () => ({ queued: 1 }), { target: { kind: 'file', name: 'a.jpg', fileIds: ['a'] }, mode: 'review' }), /did not confirm/)
})

test('policy snapshots validate the documented response and never invent a mode', () => {
  const parsed = parseCompressionPolicy({
    policy: { automatic: true, imageMiB: 5.5, videoMiB: 100, mode: 'replace', extra: true },
    jobs: [{ id: 'ignored-here' }],
    workers: [],
  })
  assert.deepEqual(parsed, { automatic: true, imageMiB: 5.5, videoMiB: 100, mode: 'replace' })
  assert.equal(parseCompressionPolicy({ policy: policy() }).mode, 'review')
  for (const data of [
    null, {}, { policy: null }, { policy: { ...policy(), mode: 'auto' } },
    { policy: { ...policy(), automatic: 'yes' } },
    { policy: { ...policy(), imageMiB: '5' } },
    { policy: { ...policy(), videoMiB: -1 } },
    { policy: { ...policy(), imageMiB: Number.NaN } },
  ]) {
    assert.throws(() => parseCompressionPolicy(data), /settings are unavailable/)
  }
})

test('queue responses must confirm both counts rather than assuming success', () => {
  assert.deepEqual(parseCompressionQueueResult({ queued: 3, skipped: 2 }), { queued: 3, skipped: 2 })
  assert.deepEqual(parseCompressionQueueResult({ queued: 0, skipped: 0 }), { queued: 0, skipped: 0 })
  for (const data of [
    null, {}, { queued: 1 }, { queued: -1, skipped: 0 }, { queued: 1.5, skipped: 0 },
    { queued: '1', skipped: 0 }, { queued: 0, skipped: '0' },
  ]) {
    assert.throws(() => parseCompressionQueueResult(data), /did not confirm/)
  }
})

test('review and automatic replacement copy clearly distinguish the consequences', () => {
  const review = compressionModeNotice({ mode: 'review' })
  const replace = compressionModeNotice({ mode: 'replace' })
  assert.equal(review.title, 'Review before replacing')
  assert.equal(review.confirmLabel, 'Queue for review')
  assert.match(review.body, /wait in review/)
  assert.match(review.body, /originals stay in place/)
  assert.match(review.body, /until you choose Replace/)
  assert.match(review.body, /7 days/)
  assert.equal(replace.title, 'Automatic replacement is on')
  assert.equal(replace.confirmLabel, 'Queue automatic replacement')
  assert.match(replace.body, /originals will be replaced automatically/)
  assert.match(replace.body, /passes verification/)
  assert.match(replace.body, /permanently deleted/)
  assert.match(replace.body, /cannot be restored from Trash/)
  assert.notEqual(review.confirmLabel, replace.confirmLabel)
  assert.notEqual(review.body, replace.body)
})

test('policy and target summaries explain scope without pretending unsupported files are queued', () => {
  assert.match(compressionPolicySummary(policy({ automatic: false })), /Automatic upload processing is off/)
  assert.match(compressionPolicySummary(policy({ automatic: true, imageMiB: 5, videoMiB: 100 })), /images above 5 MiB and videos above 100 MiB/)
  assert.match(compressionTargetCopy({ kind: 'file', name: 'a.jpg', fileIds: ['a'] }).scope, /supported image or video/)
  assert.match(compressionTargetCopy({ kind: 'folder', name: 'Trip', folderIds: ['f'] }).scope, /subfolders/)
  assert.equal(compressionTargetCopy({ kind: 'files', fileIds: ['a'] }).description, '1 selected file')
  assert.equal(compressionTargetCopy({ kind: 'files', fileIds: ['a', 'b'] }).title, 'Compress files')
  assert.match(compressionTargetCopy({ kind: 'files', fileIds: ['a', 'b'] }).scope, /Other files are skipped/)
})

test('queue result messages report both queued and skipped outcomes', () => {
  assert.equal(formatCompressionQueueResult({ queued: 3, skipped: 2 }), '3 files queued for compression; 2 files skipped.')
  assert.equal(formatCompressionQueueResult({ queued: 1, skipped: 0 }), '1 file queued for compression.')
  assert.equal(formatCompressionQueueResult({ queued: 0, skipped: 1 }), 'No files queued; 1 file was skipped.')
  assert.equal(formatCompressionQueueResult({ queued: 2, skipped: 1 }), '2 files queued for compression; 1 file skipped.')
  assert.equal(formatCompressionQueueResult({ queued: 0, skipped: 0 }), 'No files were queued for compression.')
})

test('confirmation renders the review snapshot, loading and error states', async () => {
  const { CompressionConfirmation } = await vite.ssrLoadModule('/src/components/drive/CompressionDialog.tsx')
  const render = (props) => renderToStaticMarkup(createElement(CompressionConfirmation, {
    target: { kind: 'file', name: 'photo.jpg', fileIds: ['photo'] },
    policy: null, loading: false, loadError: '', submitError: '', pending: false,
    onRetry: noop, onConfirm: noop, onClose: noop, ...props,
  }))

  const loading = render({ loading: true })
  assert.match(loading, /Loading current compression settings/)
  assert.match(loading, /<button[^>]*disabled[^>]*>Queue compression<\/button>/)

  const loadFailed = render({ loadError: 'Compression settings unavailable' })
  assert.match(loadFailed, /role="alert"/)
  assert.match(loadFailed, /Compression settings unavailable/)
  assert.match(loadFailed, /Retry settings/)

  const review = render({ policy: policy() })
  assert.match(review, /Review before replacing/)
  assert.match(review, /Queue for review/)
  assert.match(review, /Automatic upload processing is off/)
  assert.doesNotMatch(review, /Queue automatic replacement/)

  const replace = render({ policy: policy({ automatic: true, mode: 'replace' }) })
  assert.match(replace, /role="alert"[^>]*>[\s\S]*Automatic replacement is on/)
  assert.match(replace, /permanently deleted/)
  assert.match(replace, /Queue automatic replacement/)
  assert.match(replace, /images above 5 MiB and videos above 100 MiB/)

  const failed = render({ policy: policy(), submitError: 'Settings changed. Confirm the current mode.' })
  assert.match(failed, /Settings changed\. Confirm the current mode\./)
})

test('compression dialog reads the current policy and submits it as expectedMode', async () => {
  assert.match(dialogSource, /loadCompressionPolicy\(\(path, options\) => apiFetch<unknown>\(path, options\), controller\.signal\)/)
  assert.match(dialogSource, /queueCompressionJobs\(apiFetch<unknown>, \{ target, mode: policy\.mode, override \}\)/)
  assert.match(dialogSource, /setRequest\(\(current\) => \(current === request \? \{ target \} : current\)\)/)
  assert.doesNotMatch(dialogSource, /\bfetch\(/)
  assert.doesNotMatch(dialogSource + ruleSource, /\/modules\/ai|file-image-tasks|localStorage|sessionStorage/)
  assert.doesNotMatch(ruleSource, /^import /m)
})

test('dialog chrome starts closed until a target is chosen and names the current request', async () => {
  const { CompressionDialog } = await vite.ssrLoadModule('/src/components/drive/CompressionDialog.tsx')
  const html = renderToStaticMarkup(createElement(CompressionDialog, {
    target: { kind: 'folder', name: 'Vacation', folderIds: ['folder-1'] },
    onClose: noop, onQueued: noop,
  }))
  assert.match(html, /Compress folder/)
  assert.match(html, /Vacation/)
  assert.match(html, /Loading current compression settings/)
})

test('file, folder and bulk Files entry points open compression without touching unrelated flows', async () => {
  const { FileContextMenu } = await vite.ssrLoadModule('/src/components/drive/FileContextMenu.tsx')
  const { FolderContextMenu } = await vite.ssrLoadModule('/src/components/drive/FolderContextMenu.tsx')
  const file = { id: 'photo', name: 'photo.jpg', mimeType: 'image/jpeg', date: 'Today', size: '1 MB', access: 'Drive', kind: 'image', shared: 1 }
  const baseFileProps = {
    x: 0, y: 0, file, onClose: noop, starred: false, starSaving: false, onToggleStar: noop,
    onView: noop, onDownload: noop, onRename: noop, onMove: noop, onDetails: noop,
    onShare: noop, onCopyLink: noop, onInvite: noop, onDelete: noop,
  }
  assert.match(renderToStaticMarkup(createElement(FileContextMenu, { ...baseFileProps, onCompress: noop })), />Compress</)
  assert.doesNotMatch(renderToStaticMarkup(createElement(FileContextMenu, baseFileProps)), />Compress</)

  const folderProps = {
    x: 0, y: 0, folder: { id: 'folder-1', name: 'Vacation', updated: 'Today', color: '#7c9a54' },
    onClose: noop, onRename: noop, onInvite: noop, onCopyLink: noop, onDelete: noop,
  }
  assert.match(renderToStaticMarkup(createElement(FolderContextMenu, { ...folderProps, onCompress: noop })), />Compress folder</)
  assert.doesNotMatch(renderToStaticMarkup(createElement(FolderContextMenu, folderProps)), />Compress folder</)

  const { BrowserFileMenu } = await vite.ssrLoadModule('/src/modules/files/browser-menus.tsx')
  const renderFileMenu = (mimeType) => renderToStaticMarkup(createElement(BrowserFileMenu, {
    menus: { contextMenu: { file: { ...file, mimeType }, left: 0, top: 0 }, closeFileMenu: noop },
    starsState: { stars: new Set(), loading: false, saving: false },
    actions: {}, operations: {}, compression: { compressFile: noop }, notify: noop, openPreview: noop,
  }))
  assert.match(renderFileMenu('image/jpeg'), />Compress</)
  assert.doesNotMatch(renderFileMenu('text/plain'), />Compress</)
  const commands = menuSource.replace(/\s+/g, ' ')
  assert.match(commands, /isCompressibleMime\(file\.mimeType\) \? \(\) => compression\.compressFile\(\{ file, closeMenu: closeFileMenu \}\) : undefined/)
  assert.match(commands, /onCompress=\{\(\) => compression\.compressFolder\(\{ folder, closeMenu: closeFolderMenu \}\)\}/)
  assert.match(collectionSource, /onClick=\{\(\) => compression\.compressSelectedFiles\(\{ loading, selectedFileIds \}\)\}><Minimize2 size=\{16\} \/>Compress/)
  assert.match(collectionSource, />Compress<\/Button>/)
  assert.match(compressionSource, /setCompressionTarget\(\{ kind: 'file', name: file\.name, fileIds: \[file\.id\], mimeType: file\.mimeType \}\)/)
  assert.match(compressionSource, /setCompressionTarget\(\{ kind: 'files', fileIds: \[\.\.\.selectedFileIds\] \}\)/)
  assert.match(compressionSource, /setCompressionTarget\(\{ kind: 'folder', name: folder\.name, folderIds: \[folder\.id\] \}\)/)
  assert.match(compressionSource, /<CompressionDialog/)
  assert.match(compressionSource, /formatCompressionQueueResult\(result\)/)
  for (const section of ['BrowserFileMenu', 'BrowserFolderMenu', 'BrowserSelectionBar', 'BrowserCompressionDialog']) {
    assert.match(pageSource, new RegExp(`<${section}[^>]+compression=\\{compression\\}`))
  }
  for (const source of [pageSource, menuSource, collectionSource, compressionSource]) {
    assert.doesNotMatch(source, /\/modules\/ai|settings-media|file-image-tasks/)
  }
})
