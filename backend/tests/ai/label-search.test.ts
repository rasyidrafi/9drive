import { onTestFinished, test } from 'bun:test'
import assert from 'node:assert/strict'
import { fileSearch, installEvidenceSearch } from '../../src/modules/files/search.js'

Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@localhost/test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
  VIDEO_FACE_ANALYSIS_ENABLED: 'false',
})

test('file search adds scoped label evidence without replacing filename or media filters', async () => {
  assert.deepEqual((await fileSearch('owner', 'Cat')).filter, { name: { contains: 'Cat' } })
  const { galleryLabels, searchLabels } = await import('../../src/modules/ai/label-search.js')
  const { prisma } = await import('../../src/config/prisma.js')
  const original = prisma.$queryRaw
  onTestFinished(() => { prisma.$queryRaw = original })
  prisma.$queryRaw = ((query: { sql: string; values: unknown[] }) => {
    assert.deepEqual(query.values, ['owner', '%cat!%!!!_%', '%cat!%!!!_%'])
    for (const clause of ["u.role = 'admin'", "u.status = 'active'", 'r.user_id = ?',
      'FROM ai_results r', 'f.user_id = r.user_id', "f.status = 'active'", 'r.source_version = SHA2(',
      '$.labels[*].label', '$.labels[*].children[*].label', '$.objects[*].label',
      'SELECT DISTINCT r.file_id AS fileId, r.task']) assert.ok(query.sql.includes(clause), clause)
    assert.doesNotMatch(query.sql, /ai_jobs|\.status = 'completed'/)
    return [
      { fileId: 'both', task: 'image.classification' },
      { fileId: 'both', task: 'image.object_detection' },
      { fileId: 'object', task: 'image.object_detection' },
    ]
  }) as unknown as typeof original
  installEvidenceSearch(searchLabels, galleryLabels)
  const { buildGalleryQuery } = await import('../../src/modules/gallery/gallery.routes.js')
  const gallery = buildGalleryQuery('owner', { q: 'Cat', kind: 'all', order: 'desc', limit: 60, tzOffset: 0 })
  assert.match(gallery.sql, /files.name LIKE .* OR EXISTS/)
  assert.match(gallery.sql, /r.file_id = files.id/)
  assert.ok(gallery.values.includes('%cat%'))
  const { evidence, filter } = await fileSearch('owner', 'Cat%!_')
  assert.deepEqual(evidence.get('both'), ['image.classification', 'image.object_detection'])
  assert.deepEqual(evidence.get('object'), ['image.object_detection'])
  assert.deepEqual(filter, { AND: [{ OR: [
    { name: { contains: 'Cat%!_' } }, { id: { in: ['both', 'object'] } },
  ] }] })
})
