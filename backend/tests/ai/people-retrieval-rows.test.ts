import { mock, test } from 'bun:test'
import assert from 'node:assert/strict'

const queries: string[] = []

function sqlText(strings: readonly string[], values: readonly unknown[]): string {
  return strings.map((part, index) => {
    const value = values[index]
    if (index >= values.length) return part
    if (value && typeof value === 'object' && 'strings' in value && 'values' in value) {
      const nested = value as { strings: readonly string[]; values: readonly unknown[] }
      return `${part}${sqlText(nested.strings, nested.values)}`
    }
    return `${part}?`
  }).join('')
}

mock.module('../../src/config/prisma.js', () => ({
  prisma: {
    $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
      queries.push(sqlText(strings, values).replaceAll(/\s+/g, ' '))
      return [{ userId: 'owner' }]
    },
  },
}))

const { isIndexCurrent } = await import('../../src/modules/ai/people-retrieval-rows.js')

test('ignored-only published results do not block matching on stale vectors', async () => {
  const current = await isIndexCurrent({
    userId: 'owner',
    scopeEpoch: 3,
    revision: 7,
    space: {
      profileId: 'profile', task: 'face.analysis', modelId: 'model', modelRevision: 'revision',
      dimension: 2, collection: 'people-faces',
    },
  })

  assert.equal(current, true)
  const query = queries[0]
  assert.ok(query)
  assert.ok(query.includes('AND NOT (s.result_id IS NOT NULL AND s.version=r.completed_at'))
  assert.ok(query.includes('ignored_face.sample_index=-1 AND ignored_face.ignored=TRUE'))
  assert.ok(query.includes('NOT EXISTS (SELECT 1 FROM ai_people_faces active_face'))
  assert.ok(query.includes('active_face.sample_index=-1 AND active_face.ignored=FALSE'))
  assert.ok(query.includes('e.result_id IS NULL OR e.source_updated_at <> r.completed_at'))
  assert.ok(query.includes('s.result_id IS NULL OR s.version <> r.completed_at OR s.available = FALSE'))
})
