import { beforeAll, test } from 'bun:test'
import assert from 'node:assert/strict'
import { Prisma } from '@prisma/client'
import type { Tx } from '../../src/modules/ai/people-repository.js'
import { liveIdentityCover, readFacesPage, readPeoplePage } from '../../src/modules/ai/people/read.js'
import { facesQuery } from '../../src/modules/ai/people/identity-contract.js'
import { thumbnailVersion } from '../../src/modules/media/version.js'
import { loadProfileCatalog } from '../../src/modules/ai/profile-catalog.js'
import { faceProfileId } from './face-fixture.js'

beforeAll(loadProfileCatalog)

const page = { userId: 'owner', limit: 1, offset: 1, revision: 8 }
const grid = { ...page, mode: 'unified', hidden: false, query: '' } as const
const date = new Date('2027-01-18T00:00:00.000Z')

test('frames query is restricted to album views and the value 1', () => {
  const personId = '00000000-0000-4000-8000-000000000001'
  assert.equal(facesQuery.safeParse({ view: 'person', personId, frames: '1' }).success, true)
  assert.equal(facesQuery.safeParse({ view: 'identity', personId, frames: '1' }).success, true)
  assert.equal(facesQuery.safeParse({ view: 'review', frames: '1' }).success, false)
  assert.equal(facesQuery.safeParse({ view: 'ignored' }).success, true)
  assert.equal(facesQuery.safeParse({ view: 'ignored', personId }).success, false)
  assert.equal(facesQuery.safeParse({ view: 'person', personId, frames: '0' }).success, false)
})

function reader(responses: unknown[][], indexing = true) {
  const queries: { sql: string; values: unknown[] }[] = []
  const tx = {
    user: { findFirst: async () => ({ aiVectorPolicy: { face: indexing }, aiPeopleState: { enabled: true, revision: 8 } }) },
    $queryRaw: async (parts: TemplateStringsArray, ...params: unknown[]) => {
      const { sql, values } = Prisma.sql(parts, ...params)
      const response = responses[queries.length]
      queries.push({ sql: sql.replace(/\s+/g, ' '), values })
      assert.ok(response, 'unexpected query')
      return response
    },
  } as unknown as Tx
  return { tx, queries }
}

function identityRow() {
  return {
    total: 1n, id: 'identity', kind: 'identity', identityId: 'identity', name: 'Rizky',
    photoCount: 3n, frameTotal: 7n, hidden: 0, provisional: 0, manualCover: 1, coverId: 'older-manual',
    members: [{ clusterId: 'two', profileId: 's' }, { clusterId: 'one', profileId: 'a' }],
  }
}

function faceRow(overrides: Partial<{ id: string; profileId: string; personId: string | null; suggestion: string; alternative: string }> = {}) {
  return { id: 'face-a', fileId: 'same-file', profileId: 'a', personId: 'one', slot: 0, date,
    confirmed: 0, skipped: 0, ignored: 0, frameCount: 2n, suggestion: null, alternative: null, ...overrides }
}

test('consent and revision checks precede all card and face queries', async () => {
  const disabled = reader([], false)
  const stale = reader([])
  await assert.rejects(readPeoplePage(disabled.tx, grid), { code: 'PEOPLE_DISABLED' })
  await assert.rejects(readFacesPage(stale.tx, { ...page, view: 'review', revision: 7 }), { code: 'PEOPLE_CONFLICT' })
  assert.equal(disabled.queries.length + stale.queries.length, 0)
})

test('live identity cover validation rejects ignored observations in its SQL scope', async () => {
  const { tx, queries } = reader([[{ id: 'cover' }]])
  assert.equal(await liveIdentityCover(tx, { userId: 'owner', identityId: 'identity', faceId: 'cover' }), true)
  assert.match(queries[0].sql, /NOT a\.ignored AND a\.id=\? AND c\.identity_id=\?/)
})

test('grid search binds literal text, applies visibility and scope before counting and keeps totals beyond the last page', async () => {
  const { tx, queries } = reader([[{ total: 13n, id: null }]])
  const query = '%_é'
  assert.deepEqual(await readPeoplePage(tx, { ...grid, query, hidden: true, profileId: 'a', offset: 20 }), {
    revision: 8, total: 13, items: [],
  })
  const [statement] = queries
  assert.equal(statement.sql.includes(query), false)
  assert.equal(statement.values[0], 'owner')
  assert.deepEqual(statement.values.slice(-5), ['a', true, query, 1, 20])
  assert.match(statement.sql, /a\.profile_id=\? AND NOT a\.ignored AND COALESCE\(i\.hidden,FALSE\)=\? AND LOCATE/)
  assert.match(statement.sql, /COUNT\(DISTINCT file_id\).*GROUP BY kind, card_id/)
  assert.match(statement.sql, /NOT a\.ignored/)
  assert.match(statement.sql, /JOIN page_cards pc ON pc\.kind=m\.kind AND pc\.card_id=m\.card_id/)
  assert.match(statement.sql, /ORDER BY COALESCE\(manual_id=face_id,FALSE\) DESC, confirmed DESC, core DESC, profile_id, gallery_at DESC, file_id, slot, face_id/)
})

test('People grids order named cards alphabetically before pagination and keep unnamed cards last', async () => {
  for (const mode of ['unified', 'byProfile'] as const) {
    const { tx, queries } = reader([[{ total: 52n, id: null }]])
    await readPeoplePage(tx, { ...grid, mode, offset: 40 })
    const order = "ORDER BY NULLIF(TRIM(pc.name), '') IS NULL, NULLIF(TRIM(pc.name), '') COLLATE utf8mb4_unicode_ci, pc.photo_count DESC, pc.card_id, pc.kind"
    assert.ok(queries[0].sql.includes(`${order} LIMIT ? OFFSET ?`))
    assert.ok(queries[0].sql.endsWith(order))
  }
})

test('the model grid retains linked cluster cards and returns the scoped fallback cover', async () => {
  const { tx, queries } = reader([[{
    ...identityRow(), id: 'one', kind: 'cluster', manualCover: 0, coverId: 'face-a',
    members: [{ clusterId: 'one', profileId: 'a' }],
  }]])
  const { items: [card] } = await readPeoplePage(tx, { ...grid, profileId: 'a', mode: 'byProfile', offset: 0 })
  assert.equal(card.kind, 'cluster')
  assert.equal(card.identityId, 'identity')
  assert.equal(card.manualCover, false)
  assert.equal(card.coverId, 'face-a')
  assert.deepEqual(card.profileIds, ['a'])
  assert.match(queries[0].sql, /IF\(FALSE, c\.identity_id, c\.id\) AS card_id/)
})

test('identity albums select distinct files before returning all matching observations with the existing DTO', async () => {
  const source = { id: 'same-file', userId: 'owner', provider: 'S3' as const, connectedAccountId: 'account',
    providerFileId: 'key', checksum: null, sizeBytes: 123n, mimeType: 'image/jpeg' }
  const metadata = { fileName: 'photo.jpg', fileMimeType: source.mimeType, fileCreatedAt: date, fileCapturedAt: null,
    fileGalleryAt: date, fileUserId: source.userId, fileProvider: source.provider, fileConnectedAccountId: source.connectedAccountId,
    fileProviderFileId: source.providerFileId, fileChecksum: null, fileSizeBytes: source.sizeBytes,
    fileThumbnailPositionX: 0.2, fileThumbnailPositionY: 0.8, fileThumbnailOverrideVersion: null,
    fileThumbnailOverrideSource: null, fileCompressedVersion: null, fileStarred: 1, fileMediaWidth: 1200, fileMediaHeight: 800 }
  const { tx, queries } = reader([[identityRow()], [{ ...faceRow(), ...metadata },
    { ...faceRow({ id: 'face-s', profileId: 's', personId: 'two' }), ...metadata }]])
  const result = await readFacesPage(tx, { ...page, view: 'identity', personId: 'identity' })
  assert.deepEqual(result, {
    revision: 8, total: 3, frameTotal: 7,
    person: { id: 'identity', kind: 'identity', identityId: 'identity', name: 'Rizky',
      photoCount: 3, hidden: false, provisional: false, manualCover: true, coverId: 'older-manual',
      clusterIds: ['one', 'two'], profileIds: ['a', 's'] },
    items: [faceRow(), faceRow({ id: 'face-s', profileId: 's', personId: 'two' })]
      .map(row => ({ ...row, confirmed: false, skipped: false, ignored: false, frameCount: 2 })),
    files: [{ id: 'same-file', name: 'photo.jpg', mimeType: 'image/jpeg', sizeBytes: '123',
      createdAt: date.toISOString(), capturedAt: null, galleryAt: date.toISOString(),
      thumbnailPositionX: 0.2, thumbnailPositionY: 0.8, thumbnailVersion: thumbnailVersion(source), compressed: false,
      starred: true, mediaWidth: 1200, mediaHeight: 800 }],
  })
  const [card, files] = queries
  assert.match(card.sql, /c\.identity_id=\?/)
  assert.match(card.sql, /COUNT\(DISTINCT file_id\) AS photo_count , COUNT\(\*\) AS frame_count/)
  assert.match(files.sql, /SELECT DISTINCT a\.file_id, f\.gallery_at .*c\.identity_id=\? ORDER BY f\.gallery_at DESC, a\.file_id LIMIT \? OFFSET \?/)
  assert.match(files.sql, /NOT a\.ignored/)
  assert.match(files.sql, /JOIN page_files pf ON pf\.file_id=a\.file_id .*c\.identity_id=\? ORDER BY f\.gallery_at DESC, a\.file_id, a\.profile_id, a\.slot, a\.id/)
  assert.match(files.sql, /r\.completed_at=s\.version.*f\.status = 'active'.*r\.source_version = SHA2.*result_scope\.disposition IN \('available', 'archived'\)/)
  assert.equal(files.values[0], 'owner')
  assert.equal(files.values.at(-1), 'identity')
  assert.ok(files.values.some((value, index, values) => value === 'identity' &&
    values[index + 1] === 1 && values[index + 2] === 1 && values[index + 3] === 'owner'))
})

test('a profile-scoped cluster album with no eligible members is not found', async () => {
  const { tx, queries } = reader([[{ total: 0n, id: null }]])
  await assert.rejects(readFacesPage(tx, { ...page, view: 'person', personId: 'one', profileId: 's' }), { code: 'PEOPLE_NOT_FOUND' })
  assert.match(queries[0].sql, /a\.profile_id=\? AND NOT a\.ignored AND c\.id=\?/)
  assert.equal(queries[0].values[0], 'owner')
  assert.deepEqual(queries[0].values.slice(-4), ['s', 'one', 1, 0])
})

test('frame albums count observations and rank media before paging', async () => {
  const metadata = { fileName: 'clip.mp4', fileMimeType: 'video/mp4', fileCreatedAt: date, fileCapturedAt: null,
    fileGalleryAt: date, fileUserId: 'owner', fileProvider: 'S3', fileConnectedAccountId: 'account',
    fileProviderFileId: 'key', fileChecksum: null, fileSizeBytes: 123n, fileThumbnailPositionX: 0.5,
    fileThumbnailPositionY: 0.5, fileThumbnailOverrideVersion: null, fileThumbnailOverrideSource: null,
    fileCompressedVersion: null, fileStarred: 0, fileMediaWidth: null, fileMediaHeight: null }
  const { tx, queries } = reader([[{ ...identityRow(), frameTotal: 12n }], [{ ...faceRow({ profileId: faceProfileId }), ...metadata, fileIndex: 2n,
    frameIndex: '0', privateRaw: { secret: true }, frameDigests: [{ digest: 'a'.repeat(64), timestampMs: 250 }] }]])
  const result = await readFacesPage(tx, { ...page, view: 'identity', personId: 'identity', frames: '1' })
  assert.ok('frameTotal' in result && 'files' in result)
  assert.equal(result.total, 12)
  assert.equal(result.frameTotal, 12)
  assert.equal(result.person?.photoCount, 3)
  assert.equal(result.items[0]?.fileIndex, 2)
  assert.equal(result.items[0]?.timestampMs, 250)
  assert.equal('privateRaw' in result.items[0], false)
  assert.equal('frameDigests' in result.items[0], false)
  assert.equal('frameIndex' in result.items[0], false)
  assert.equal(result.files?.length, 1)
  assert.match(queries[0].sql, /c\.identity_id=\?.*COUNT\(\*\) AS frame_count/)
  assert.match(queries[1].sql, /JSON_EXTRACT\(r\.result, CONCAT\('\$\.faces\[', a\.slot, '\]\.frameIndex'\)\)/)
  assert.doesNotMatch(queries[1].sql, /r\.result AS/)
  assert.match(queries[1].sql, /DENSE_RANK\(\) OVER \(ORDER BY f\.gallery_at DESC, a\.file_id\) - 1/)
  assert.match(queries[1].sql, /SELECT id, fileIndex FROM ranked ORDER BY gallery_at DESC, file_id, profile_id, slot, id LIMIT \? OFFSET \?/)
  assert.match(queries[1].sql, /JOIN page_faces pf ON pf\.id=a\.id/)
})

test('review uses face offsets and counts only rows with visible, live, non-rejected choices', async () => {
  const { tx, queries } = reader([[{ total: 2n }], [faceRow({ suggestion: 'one', alternative: 'another' })], [{
    ...identityRow(), id: 'one', kind: 'cluster', manualCover: 0, members: [{ clusterId: 'one', profileId: 'a' }],
  }, {
    ...identityRow(), id: 'another', kind: 'cluster', identityId: null, manualCover: 0,
    members: [{ clusterId: 'another', profileId: 'a' }],
  }]])
  const result = await readFacesPage(tx, { ...page, view: 'review' })
  assert.equal(result.person, null)
  assert.equal(result.total, 2)
  assert.equal(result.items[0]?.suggestion?.id, 'one')
  assert.equal(result.items[0]?.alternative?.id, 'another')
  const [count, faces, choices] = queries
  assert.match(count.sql, /WITH live_observations AS \( SELECT DISTINCT .*r\.source_version = SHA2/)
  assert.match(count.sql, /WHERE a\.user_id=\?.*NOT a\.ignored/)
  assert.match(count.sql, /visible_candidates AS \( SELECT DISTINCT a\.user_id, a\.profile_id, a\.cluster_id .*COALESCE\(i\.hidden,FALSE\)=FALSE/)
  assert.match(count.sql, /SELECT COUNT\(\*\).*JOIN visible_candidates suggested .*suggested\.profile_id=a\.profile_id.*suggested\.cluster_id=a\.suggestion/)
  assert.match(count.sql, /JOIN visible_candidates other_choice .*other_choice\.profile_id=a\.profile_id.*other_choice\.cluster_id=a\.alternative/)
  assert.match(count.sql, /sr\.cluster_id=a\.suggestion.*ar\.cluster_id=a\.alternative.*COALESCE\(i\.hidden,FALSE\)=FALSE.*sr\.face_id IS NULL AND ar\.face_id IS NULL/)
  assert.equal(count.sql.match(/FROM ai_people_faces/g)?.length, 1)
  assert.equal(faces.sql.match(/FROM ai_people_faces/g)?.length, 1)
  assert.match(faces.sql, /ORDER BY a\.gallery_at DESC, a\.file_id, a\.profile_id, a\.slot, a\.id LIMIT \? OFFSET \?/)
  assert.doesNotMatch(faces.sql, /page_files/)
  assert.equal(faces.values[0], 'owner')
  assert.deepEqual(faces.values.slice(-2), [1, 1])
  assert.doesNotMatch(choices.sql, /TRIM\(pc\.name\)/)
  assert.equal(choices.values[0], 'owner')
  assert.deepEqual(choices.values.slice(-3), ['["one","another"]', 2, 0])
})

test('unassigned does not require choices, and a missing visible choice is returned as null', async () => {
  const { tx, queries } = reader([[{ total: 2n }], [faceRow({ personId: null, suggestion: 'hidden' })], [{ total: 0n, id: null }]])
  const result = await readFacesPage(tx, { ...page, view: 'unassigned' })
  assert.equal(result.total, 2)
  assert.equal(result.items[0]?.suggestion, null)
  const [count, faces, choices] = queries
  assert.match(count.sql, /NOT a\.ignored AND \(a\.cluster_id IS NULL OR a\.cluster_id=''\)/)
  assert.doesNotMatch(count.sql, /candidate|ai_people_rejections/)
  assert.match(faces.sql, /LIMIT \? OFFSET \?/)
  assert.match(choices.sql, /COALESCE\(i\.hidden,FALSE\)=FALSE AND c\.id IN/)
})

test('ignored is an owner-scoped paginated face queue with ignore and split frame fields', async () => {
  const row = { ...faceRow({ id: 'ignored-face', personId: null }), ignored: 1, frameCount: 3n }
  const { tx, queries } = reader([[{ total: 1n }], [{ ...row, suggestion: null, alternative: null }]])
  const result = await readFacesPage(tx, { ...page, offset: 0, view: 'ignored', profileId: 'a' })
  assert.equal(result.total, 1)
  assert.deepEqual(result.items[0], {
    ...row, confirmed: false, skipped: false, ignored: true, frameCount: 3,
    suggestion: null, alternative: null,
  })
  assert.match(queries[0].sql, /a\.profile_id=\? AND a\.ignored/)
  assert.match(queries[1].sql, /GREATEST\(COALESCE\(JSON_LENGTH\(a\.frames\),0\),1\) AS frameCount/)
  assert.match(queries[1].sql, /CASE WHEN a\.ignored THEN NULL ELSE a\.cluster_id END AS personId/)
  assert.deepEqual(queries[0].values.slice(-1), ['a'])
  assert.match(queries[1].sql, /NOT a\.ignored/)
})
