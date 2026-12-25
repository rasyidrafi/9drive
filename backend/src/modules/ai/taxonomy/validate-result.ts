import { z } from 'zod'
import { terminalRoot, type TaxonomyDocument } from './types.js'

// Hierarchical classification result, validated against one pinned taxonomy version.
// Stored shape (v1): { taxonomyVersion, labels: [{ label, score, children?: [{ label, score }] }] }
// `label` must equal the master label for that node exactly (case-sensitive) so
// stored results stay readable display text across catalogue versions.

const score = z.number().min(0).max(1)
const breathableLabel = z.string().normalize('NFC').trim().min(1).max(80)
  .refine(value => !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value), 'Expected a printable label')

const childResult = z.strictObject({ label: breathableLabel, score })
const rootResult = z.strictObject({
  label: breathableLabel,
  score,
  children: z.array(childResult).max(64).optional(),
})

/** Structural shape only; semantic checks run in validateAgainstTaxonomy.
 *  Case-folded duplicate roots are rejected here too (taxonomy-independent). */
export const hierarchicalClassificationSchema = z.strictObject({
  taxonomyVersion: z.number().int().min(1),
  labels: z.array(rootResult).min(1)
    .refine(rows => new Set(rows.map(row => row.label.normalize('NFKC').toLowerCase())).size === rows.length,
      'Duplicate labels'),
})

export type HierarchicalClassification = z.infer<typeof hierarchicalClassificationSchema>

/**
 * Validate a hierarchical result against its pinned taxonomy document.
 * Throws on the first violated rule — callers map failures to 400 without
 * leaking which node broke (same stance as other result validation).
 *
 * Rules:
 * - taxonomyVersion in the payload must equal the pinned document version
 * - every root label is a master root label; every child label is a master child of that root
 * - at most maxChildrenPerRoot emitted children per root; ≤1..maxRoots roots
 * - total nodes (roots + emitted children) ≤ maxNodesPerImage
 * - a root with requiresChild=true must emit ≥1 child
 * - the terminal fallback (`other`) is exclusive: alone, with no children
 * - duplicates rejected case-insensitively per level
 */
export function validateAgainstTaxonomy(doc: TaxonomyDocument, value: HierarchicalClassification): void {
  const fail = (message: string): never => { throw new Error(message) }

  if (value.taxonomyVersion !== doc.version) fail('taxonomy version mismatch')
  if (value.labels.length > doc.maxRoots) fail('too many roots')

  const byLabel = new Map(doc.roots.map(root => [root.label, root]))
  const seenRoots = new Set<string>()
  let total = 0

  for (const entry of value.labels) {
    const root = byLabel.get(entry.label)
    if (root === undefined) fail(`unknown root label: ${entry.label}`)
    const foundRoot = root as NonNullable<typeof root>
    const rootKey = entry.label.normalize('NFKC').toLowerCase()
    if (seenRoots.has(rootKey)) fail(`duplicate root label: ${entry.label}`)
    seenRoots.add(rootKey)

    total += 1
    const emitted = entry.children ?? []
    if (emitted.length > doc.maxChildrenPerRoot) fail(`too many children for ${foundRoot.id}`)

    const childByLabel = new Map(foundRoot.children.map(child => [child.label, child]))
    const seenChildren = new Set<string>()
    for (const child of emitted) {
      if (!childByLabel.has(child.label)) fail(`unknown child label: ${child.label} under ${foundRoot.id}`)
      const childKey = child.label.normalize('NFKC').toLowerCase()
      if (seenChildren.has(childKey)) fail(`duplicate child label: ${child.label}`)
      seenChildren.add(childKey)
      total += 1
    }

    if (foundRoot.requiresChild && emitted.length === 0) fail(`root ${foundRoot.id} requires at least one child`)
    if (foundRoot.terminal === true && emitted.length > 0) fail('terminal root cannot have children')
  }

  if (total > doc.maxNodesPerImage) fail('node budget exceeded')

  const terminal = terminalRoot(doc)
  if (terminal && value.labels.length > 1 && value.labels.some(entry => entry.label === terminal.label)) {
    fail('terminal fallback must be reported alone')
  }
}
