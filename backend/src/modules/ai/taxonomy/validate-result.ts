import { z } from 'zod'
import { MAX_LABEL_LENGTH, MAX_NODES_PER_IMAGE, terminalRoot, type TaxonomyDocument, type TaxonomyRoot } from './types.js'

const score = z.number().min(0).max(1)
const breathableLabel = z.string().normalize('NFC').trim().min(1).max(MAX_LABEL_LENGTH)
  .refine(value => !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value), 'Expected a printable label')

const childResult = z.strictObject({ label: breathableLabel, score })
const rootResult = z.strictObject({
  label: breathableLabel,
  score,
  children: z.array(childResult).max(MAX_NODES_PER_IMAGE).optional(),
})

function labelKey(label: string) {
  return label.normalize('NFKC').toLowerCase()
}

export const hierarchicalClassificationSchema = z.strictObject({
  taxonomyVersion: z.number().int().min(1),
  labels: z.array(rootResult).min(1)
    .refine(rows => new Set(rows.map(row => labelKey(row.label))).size === rows.length,
      'Duplicate labels'),
})

export type HierarchicalClassification = z.infer<typeof hierarchicalClassificationSchema>

function validateChildren(root: TaxonomyRoot, options: { emitted: z.infer<typeof childResult>[]; limit: number }) {
  const { emitted, limit } = options
  if (emitted.length > limit) throw new Error(`too many children for ${root.id}`)
  const allowed = new Set(root.children.map(child => child.label))
  const seen = new Set<string>()
  for (const child of emitted) {
    if (!allowed.has(child.label)) throw new Error(`unknown child label: ${child.label} under ${root.id}`)
    const key = labelKey(child.label)
    if (seen.has(key)) throw new Error(`duplicate child label: ${child.label}`)
    seen.add(key)
  }
  if (root.requiresChild && emitted.length === 0) throw new Error(`root ${root.id} requires at least one child`)
  if (root.terminal === true && emitted.length > 0) throw new Error('terminal root cannot have children')
}

function validateTerminalFallback(doc: TaxonomyDocument, labels: HierarchicalClassification['labels']) {
  const terminal = terminalRoot(doc)
  if (terminal && labels.length > 1 && labels.some(entry => entry.label === terminal.label)) {
    throw new Error('terminal fallback must be reported alone')
  }
}

export function validateAgainstTaxonomy(doc: TaxonomyDocument, value: HierarchicalClassification): void {
  if (value.taxonomyVersion !== doc.version) throw new Error('taxonomy version mismatch')
  if (value.labels.length > doc.maxRoots) throw new Error('too many roots')
  const byLabel = new Map(doc.roots.map(root => [root.label, root]))
  const seenRoots = new Set<string>()
  let total = value.labels.length

  for (const entry of value.labels) {
    const root = byLabel.get(entry.label)
    if (root === undefined) throw new Error(`unknown root label: ${entry.label}`)
    const rootKey = labelKey(entry.label)
    if (seenRoots.has(rootKey)) throw new Error(`duplicate root label: ${entry.label}`)
    seenRoots.add(rootKey)

    const emitted = entry.children ?? []
    validateChildren(root, { emitted, limit: doc.maxChildrenPerRoot })
    total += emitted.length
  }

  if (total > doc.maxNodesPerImage) throw new Error('node budget exceeded')

  validateTerminalFallback(doc, value.labels)
}
