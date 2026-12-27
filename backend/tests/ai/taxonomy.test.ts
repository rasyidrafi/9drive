import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { DEFAULT_TAXONOMY_V1 } from '../../src/modules/ai/taxonomy/seed.js'
import { parseTaxonomyDocument } from '../../src/modules/ai/taxonomy/types.js'
import {
  hierarchicalClassificationSchema, validateAgainstTaxonomy,
} from '../../src/modules/ai/taxonomy/validate-result.js'
import { resultSchema } from '../../src/modules/ai/tasks.js'

test('seed v1 is a valid 12-root, depth-2 taxonomy with a single terminal fallback', () => {
  const doc = parseTaxonomyDocument(DEFAULT_TAXONOMY_V1)
  assert.equal(doc.version, 1)
  assert.equal(doc.roots.length, 12)
  assert.equal(doc.maxRoots, 12)
  assert.equal(doc.maxChildrenPerRoot, 4)
  assert.equal(doc.maxNodesPerImage, 64)

  const terminals = doc.roots.filter(r => r.terminal === true)
  assert.deepEqual(terminals.map(r => r.id), ['other'])
  assert.equal(terminals[0].children.length, 0)
  assert.equal(terminals[0].requiresChild, false)

  // requiresChild roots are exactly the agreed four
  assert.deepEqual(doc.roots.filter(r => r.requiresChild).map(r => r.id).sort(),
    ['animal', 'document', 'food', 'vehicle'])

  // every non-terminal root lists its other_<id> escape child
  for (const root of doc.roots) {
    if (root.terminal) continue
    assert.ok(root.children.length >= 1, root.id)
    assert.ok(root.children.some(c => c.id === `other_${root.id}`), `${root.id} escape child`)
  }

  // worst-case emission stays inside the 64 node budget: 12 roots + 11×4 children = 56
  const concrete = doc.roots.filter(r => !r.terminal).length
  assert.ok(doc.roots.length + concrete * doc.maxChildrenPerRoot <= doc.maxNodesPerImage)
})

test('taxonomy document validation rejects unsafe catalogues', () => {
  const clone = () => JSON.parse(JSON.stringify(DEFAULT_TAXONOMY_V1)) as typeof DEFAULT_TAXONOMY_V1

  const dupRoot = clone(); dupRoot.roots[1].id = dupRoot.roots[0].id
  assert.equal(parseTaxonomyDocumentSafe(dupRoot), false)

  const dupChild = clone(); dupChild.roots[1].children[1].id = dupChild.roots[1].children[0].id
  assert.equal(parseTaxonomyDocumentSafe(dupChild), false)

  const noEscape = clone()
  noEscape.roots[1].children = noEscape.roots[1].children.filter(c => c.id !== 'other_animal')
  assert.equal(parseTaxonomyDocumentSafe(noEscape), false)

  const terminalWithChildren = clone()
  terminalWithChildren.roots[11].children = [{ id: 'misc', label: 'misc' }]
  assert.equal(parseTaxonomyDocumentSafe(terminalWithChildren), false)

  const twoTerminals = clone(); twoTerminals.roots[0].terminal = true
  assert.equal(parseTaxonomyDocumentSafe(twoTerminals), false)

  const childless = clone(); childless.roots[1].children = []
  assert.equal(parseTaxonomyDocumentSafe(childless), false)

  const tooManyRoots = clone()
  tooManyRoots.roots = [...tooManyRoots.roots, { id: 'extra_root', label: 'extra', requiresChild: false, children: [{ id: 'other_extra_root', label: 'other extra' }] }]
  assert.equal(parseTaxonomyDocumentSafe(tooManyRoots), false)
})

function parseTaxonomyDocumentSafe(value: unknown): boolean {
  try { parseTaxonomyDocument(value); return true } catch { return false }
}

function hierarchical(overrides: Record<string, unknown> = {}) {
  const base = {
    taxonomyVersion: 1,
    labels: [
      { label: 'animal', score: 0.91, children: [{ label: 'dog', score: 0.84 }] },
      { label: 'person', score: 0.86 },
      { label: 'landscape', score: 0.52, children: [{ label: 'park or garden', score: 0.4 }] },
    ],
  }
  return { ...base, ...overrides }
}

test('hierarchical results validate against the pinned seed taxonomy', () => {
  const doc = parseTaxonomyDocument(DEFAULT_TAXONOMY_V1)
  assert.doesNotThrow(() => validateAgainstTaxonomy(doc, hierarchical() as never))

  // optional roots may omit children; requiresChild roots may use their other_* escape
  assert.doesNotThrow(() => validateAgainstTaxonomy(doc, hierarchical({
    labels: [{ label: 'animal', score: 0.9, children: [{ label: 'other animal', score: 0.5 }] }],
  }) as never))

  // terminal fallback alone is valid
  assert.doesNotThrow(() => validateAgainstTaxonomy(doc, hierarchical({
    labels: [{ label: 'other', score: 1 }],
  }) as never))
})

test('hierarchical validation rejects unknown nodes, missing required children, budget overflow and mixing', () => {
  const doc = parseTaxonomyDocument(DEFAULT_TAXONOMY_V1)
  const rejects = (value: unknown) =>
    assert.throws(() => validateAgainstTaxonomy(doc, value as never))

  rejects(hierarchical({ taxonomyVersion: 2 }))                                   // wrong pinned version
  rejects(hierarchical({ labels: [{ label: 'spaceship', score: 1 }] }))          // unknown root
  rejects(hierarchical({ labels: [{ label: 'animal', score: 1, children: [{ label: 'cat', score: 1 }, { label: 'dog', score: 1 }, { label: 'bird', score: 1 }, { label: 'insect', score: 1 }, { label: 'wild animal', score: 1 }] }] })) // >4 children
  rejects(hierarchical({ labels: [{ label: 'animal', score: 1 }] }))             // requiresChild, none emitted
  rejects(hierarchical({ labels: [{ label: 'animal', score: 1, children: [] }] })) // requiresChild, empty
  rejects(hierarchical({ labels: [{ label: 'vehicle', score: 1, children: [{ label: 'dog', score: 1 }] }] })) // child of wrong root
  rejects(hierarchical({ labels: [{ label: 'other', score: 1 }, { label: 'person', score: 0.5 }] })) // terminal not exclusive
  rejects(hierarchical({ labels: [{ label: 'person', score: 1 }, { label: 'Person', score: 0.5 }] })) // duplicate root (case-folded)
  rejects(hierarchical({ labels: [{ label: 'animal', score: 1, children: [{ label: 'dog', score: 1 }, { label: 'Dog', score: 0.5 }] }] })) // duplicate child
  rejects(hierarchical({ labels: [{ label: 'animal', score: 1, children: [{ label: 'spaceship', score: 1 }] }] })) // unknown child
})

test('node budget counts roots + emitted children combined (max 64)', () => {
  const doc = parseTaxonomyDocument(DEFAULT_TAXONOMY_V1)
  // Worst case by construction: all 11 concrete roots (the terminal fallback can
  // never co-exist with them), each emitting its 4 allowed children
  // = 11 + 11×4 = 55 ≤ 64. Required-child roots use their other_* escape
  // so the payload is otherwise valid.
  const escape: Record<string, string> = {
    animal: 'other animal', food: 'other food', document: 'other document', vehicle: 'other vehicle',
  }
  const labels = doc.roots.filter(root => !root.terminal).map(root => ({
    label: root.label, score: 0.5,
    children: root.requiresChild
      ? [{ label: escape[root.id], score: 0.5 }]
      : root.children.slice(0, 4).map(c => ({ label: c.label, score: 0.5 })),
  }))
  assert.doesNotThrow(() => validateAgainstTaxonomy(doc, { taxonomyVersion: 1, labels } as never))
})

test('result schema accepts only the hierarchical classification shape', () => {
  const hier = hierarchical()
  const completion = resultSchema.parse(hier)
  assert.equal(completion.task, 'image.classification')
  assert.deepEqual(JSON.parse(completion.json), hier)

  // Flat pre-taxonomy shape is not accepted anywhere.
  const flat = { labels: [{ label: 'cat', score: 0.93 }, { label: 'indoor', score: 0.21 }] }
  assert.equal(resultSchema.safeParse(flat).success, false)
  assert.equal(hierarchicalClassificationSchema.safeParse(flat).success, false)
  assert.equal(hierarchicalClassificationSchema.safeParse(hier).success, true)
  // extra fields stay forbidden
  assert.equal(resultSchema.safeParse({ ...hier, extra: 1 }).success, false)
  assert.equal(resultSchema.safeParse({ labels: [{ label: 'cat', score: 0.9, children: [] }] }).success, false)
})
