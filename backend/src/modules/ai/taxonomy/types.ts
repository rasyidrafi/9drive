import { z } from 'zod'

// Classification taxonomy (master label data), max depth 2: roots + optional children.
// Versions are immutable once stored; classification jobs pin one at claim time.

const nodeId = z.string().regex(/^[a-z][a-z0-9_]{0,35}$/)
const nodeLabel = z.string().trim().min(1).max(80)

const childNode = z.strictObject({ id: nodeId, label: nodeLabel })
const rootNode = z.strictObject({
  id: nodeId,
  label: nodeLabel,
  requiresChild: z.boolean(),
  terminal: z.boolean().optional(),
  children: z.array(childNode).max(32),
})

export type TaxonomyChild = z.infer<typeof childNode>
export type TaxonomyRoot = z.infer<typeof rootNode>
export type TaxonomyDocument = {
  version: number
  maxRoots: number
  maxChildrenPerRoot: number
  maxNodesPerImage: number
  roots: TaxonomyRoot[]
}

function uniqueIds<T extends { id: string }>(rows: T[]): boolean {
  return new Set(rows.map(row => row.id)).size === rows.length
}

/**
 * Validate a stored or proposed taxonomy document. Structural rules only —
 * callers persist the validated document verbatim.
 *
 * - 1..12 roots, IDs unique (case-sensitive master IDs)
 * - exactly ≤1 root may be marked terminal (the fallback), terminal roots have no children
 * - a root that requires a child must list at least one child
 * - every root that allows children (non-terminal) must list a catalogue `other_*` child,
 *   so "requires child" always has a legitimate escape when nothing specific fits
 * - every non-terminal root already lists ≥1 child (catalogue size is separate
 *   from the per-image emission limit)
 */
export const taxonomyDocumentSchema = z.strictObject({
  version: z.number().int().min(1).max(1_000_000),
  maxRoots: z.literal(12),
  maxChildrenPerRoot: z.literal(4),
  maxNodesPerImage: z.literal(64),
  roots: z.array(rootNode).min(1).max(12),
}).superRefine((doc, ctx) => {
  if (!uniqueIds(doc.roots)) {
    ctx.addIssue({ code: 'custom', path: ['roots'], message: 'Duplicate root IDs.' })
  }
  const terminals = doc.roots.filter(root => root.terminal === true)
  if (terminals.length > 1) {
    ctx.addIssue({ code: 'custom', path: ['roots'], message: 'At most one root may be terminal.' })
  }
  for (const root of doc.roots) {
    const path = ['roots', root.id]
    if (!uniqueIds(root.children)) {
      ctx.addIssue({ code: 'custom', path: [...path, 'children'], message: `Duplicate child IDs under ${root.id}.` })
    }
    if (root.terminal === true) {
      if (root.children.length > 0) {
        ctx.addIssue({ code: 'custom', path: [...path, 'children'], message: 'A terminal root has no children.' })
      }
      if (root.requiresChild) {
        ctx.addIssue({ code: 'custom', path: [...path, 'requiresChild'], message: 'A terminal root cannot require a child.' })
      }
      continue
    }
    if (root.children.length === 0) {
      ctx.addIssue({ code: 'custom', path: [...path, 'children'], message: `Root ${root.id} lists no children.` })
      continue
    }
    if (!root.children.some(child => child.id === `other_${root.id}`)) {
      ctx.addIssue({ code: 'custom', path: [...path, 'children'], message: `Root ${root.id} must list its other_${root.id} fallback child.` })
    }
    if (root.requiresChild && root.children.length === 0) {
      ctx.addIssue({ code: 'custom', path: [...path, 'requiresChild'], message: `Root ${root.id} requires a child but lists none.` })
    }
  }
  // Worst-case emission must stay inside the per-image node budget:
  // roots + (concrete roots × max children). The terminal fallback never carries children.
  const concrete = doc.roots.length - terminals.length
  const worstCase = doc.roots.length + concrete * doc.maxChildrenPerRoot
  if (worstCase > doc.maxNodesPerImage) {
    ctx.addIssue({ code: 'custom', path: ['roots'], message: `Worst-case node count ${worstCase} exceeds maxNodesPerImage ${doc.maxNodesPerImage}.` })
  }
})

export function parseTaxonomyDocument(value: unknown): TaxonomyDocument {
  return taxonomyDocumentSchema.parse(value)
}

export function terminalRoot(doc: TaxonomyDocument): TaxonomyRoot | undefined {
  return doc.roots.find(root => root.terminal === true)
}
