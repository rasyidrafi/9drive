import assert from 'node:assert/strict'
import { test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'

const bundle = await build({
  configFile: false, envFile: false, logLevel: 'warn',
  plugins: [{ name: 'listing-binding-stub', enforce: 'pre',
    resolveId(source, importer) { return importer?.endsWith('/thumbnail-listing-grants.ts') && source === './thumbnail-database' ? '\0binding' : null },
    load(id) { return id === '\0binding' ? 'export const thumbnailBinding = () => globalThis.__listingBinding' : null },
  }],
  build: { write: false, lib: { entry: fileURLToPath(new URL('../src/lib/thumbnail-listing-grants.ts', import.meta.url)), formats: ['es'] },
    rollupOptions: { output: { codeSplitting: false } } },
})
const output = Array.isArray(bundle) ? bundle[0].output : bundle.output
const grants = await import(`data:text/javascript;base64,${Buffer.from(output.find(item => item.type === 'chunk').code).toString('base64')}`)
const version = 'a'.repeat(64)
const grant = revision => ({ id: 'file', state: 'ready', local: true, version, revision: revision.repeat(64), digest: 'c'.repeat(64), bytes: 10 })
const page = (...items) => ({ files: [{ id: 'file' }], thumbnailGrants: items })

test('listing grants are single-use, session-bound, revocable and resistant to late responses', () => {
  globalThis.__listingBinding = 'session-a'
  try {
    const old = grants.beginThumbnailListing('/gallery?page=1')
    const newer = grants.beginThumbnailListing('/files?page=2')
    grants.acceptThumbnailListing(newer, page(grant('b')))
    grants.acceptThumbnailListing(old, page(grant('d')))
    assert.equal(grants.takeThumbnailListingGrant('file', version).revision, 'b'.repeat(64))
    assert.equal(grants.takeThumbnailListingGrant('file', version), undefined)
    const invalidated = grants.beginThumbnailListing('/gallery')
    grants.invalidateThumbnailListingGrants('file')
    grants.acceptThumbnailListing(invalidated, page(grant('b')))
    assert.equal(grants.takeThumbnailListingGrant('file', version), undefined)
    const previousSession = grants.beginThumbnailListing('/files')
    globalThis.__listingBinding = 'session-b'
    grants.acceptThumbnailListing(previousSession, page(grant('b')))
    assert.equal(grants.takeThumbnailListingGrant('file', version), undefined)
    assert.equal(grants.beginThumbnailListing('/files/batch/thumbnails', 'POST'), undefined)
  } finally { delete globalThis.__listingBinding; grants.invalidateThumbnailListingGrants() }
})

test('malformed and duplicate listed grants fail closed rather than authorizing bytes', () => {
  globalThis.__listingBinding = 'session-a'
  try {
    for (const items of [[{ ...grant('b'), bytes: -1 }], [grant('b'), grant('d')]]) {
      const ticket = grants.beginThumbnailListing('/gallery')
      grants.acceptThumbnailListing(ticket, page(...items))
      assert.equal(grants.takeThumbnailListingGrant('file', version).state, 'denied')
    }
    const ticket = grants.beginThumbnailListing('/files')
    grants.acceptThumbnailListing(ticket, { files: [{ id: 'different' }], thumbnailGrants: [grant('b')] })
    assert.equal(grants.takeThumbnailListingGrant('file', version), undefined)
  } finally { delete globalThis.__listingBinding; grants.invalidateThumbnailListingGrants() }
})


test('album listings authorize only verified cover file IDs and remain one-use and session-bound', () => {
  globalThis.__listingBinding = 'session-a'
  try {
    const ticket = grants.beginThumbnailListing('/library/albums?limit=20')
    assert.ok(ticket)
    grants.acceptThumbnailListing(ticket, {
      albums: [{ id: 'album', coverFileId: 'file' }, { id: 'other', coverFileId: null }, { id: 'bad', coverFileId: '../unsafe' }],
      thumbnailGrants: [grant('b'), { ...grant('d'), id: 'album' }, { ...grant('d'), id: 'other' }, { ...grant('d'), id: '../unsafe' }],
    })
    assert.equal(grants.takeThumbnailListingGrant('album', version), undefined)
    assert.equal(grants.takeThumbnailListingGrant('other', version), undefined)
    assert.equal(grants.takeThumbnailListingGrant('../unsafe', version), undefined)
    assert.equal(grants.takeThumbnailListingGrant('file', version).revision, 'b'.repeat(64))
    assert.equal(grants.takeThumbnailListingGrant('file', version), undefined)
    assert.equal(grants.beginThumbnailListing('/library/albums/album'), undefined)
    assert.equal(grants.beginThumbnailListing('/library/albums', 'POST'), undefined)

    const invalidated = grants.beginThumbnailListing('/library/albums')
    grants.invalidateThumbnailListingGrants('file')
    grants.acceptThumbnailListing(invalidated, { albums: [{ coverFileId: 'file' }], thumbnailGrants: [grant('b')] })
    assert.equal(grants.takeThumbnailListingGrant('file', version), undefined)
    const oldSession = grants.beginThumbnailListing('/library/albums')
    globalThis.__listingBinding = 'session-b'
    grants.acceptThumbnailListing(oldSession, { albums: [{ coverFileId: 'file' }], thumbnailGrants: [grant('b')] })
    assert.equal(grants.takeThumbnailListingGrant('file', version), undefined)
  } finally { delete globalThis.__listingBinding; grants.invalidateThumbnailListingGrants() }
})

test('album and file listing tickets cannot authorize another response shape and respect ordering', () => {
  globalThis.__listingBinding = 'session-a'
  try {
    const album = grants.beginThumbnailListing('/library/albums')
    grants.acceptThumbnailListing(album, page(grant('b')))
    assert.equal(grants.takeThumbnailListingGrant('file', version), undefined)
    const files = grants.beginThumbnailListing('/files')
    grants.acceptThumbnailListing(files, { albums: [{ coverFileId: 'file' }], thumbnailGrants: [grant('b')] })
    assert.equal(grants.takeThumbnailListingGrant('file', version), undefined)
    const older = grants.beginThumbnailListing('/library/albums')
    const newer = grants.beginThumbnailListing('/gallery')
    grants.acceptThumbnailListing(newer, page(grant('d')))
    grants.acceptThumbnailListing(older, { albums: [{ coverFileId: 'file' }], thumbnailGrants: [grant('b')] })
    assert.equal(grants.takeThumbnailListingGrant('file', version).revision, 'd'.repeat(64))
  } finally { delete globalThis.__listingBinding; grants.invalidateThumbnailListingGrants() }
})

test('local listing grants with remote or cache fields fail closed even when the fields are false or null', () => {
  globalThis.__listingBinding = 'session-a'
  try {
    for (const extra of [{ cached: false }, { cached: true }, { url: null }, { url: '/files/file/thumbnail' }, { ifMatch: null }, { ifMatch: 'etag' }]) {
      const ticket = grants.beginThumbnailListing('/library/albums')
      grants.acceptThumbnailListing(ticket, { albums: [{ coverFileId: 'file' }], thumbnailGrants: [{ ...grant('b'), ...extra }] })
      assert.deepEqual(grants.takeThumbnailListingGrant('file', version), { id: 'file', state: 'denied' })
    }
  } finally { delete globalThis.__listingBinding; grants.invalidateThumbnailListingGrants() }
})
