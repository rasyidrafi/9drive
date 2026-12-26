import { z } from 'zod'

export const MAX_LABEL_LENGTH = 80
const MAX_CATALOGUE_CHILDREN = 32
const MAX_TAXONOMY_VERSION = 1_000_000
const MAX_ROOTS = 12
const MAX_CHILDREN_PER_ROOT = 4
export const MAX_NODES_PER_IMAGE = 64

const nodeId = z.string().regex(/^[a-z][a-z0-9_]{0,35}$/)
const nodeLabel = z.string().trim().min(1).max(MAX_LABEL_LENGTH)

const childNode = z.strictObject({ id: nodeId, label: nodeLabel })
const rootNode = z.strictObject({
  id: nodeId,
  label: nodeLabel,
  requiresChild: z.boolean(),
  terminal: z.boolean().optional(),
  children: z.array(childNode).max(MAX_CATALOGUE_CHILDREN),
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

function validateRoot(root: TaxonomyRoot, ctx: z.core.$RefinementCtx) {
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
    return
  }
  if (root.children.length === 0) {
    ctx.addIssue({ code: 'custom', path: [...path, 'children'], message: `Root ${root.id} lists no children.` })
  } else if (!root.children.some(child => child.id === `other_${root.id}`)) {
    ctx.addIssue({ code: 'custom', path: [...path, 'children'], message: `Root ${root.id} must list its other_${root.id} fallback child.` })
  }
}

export const taxonomyDocumentSchema = z.strictObject({
  version: z.number().int().min(1).max(MAX_TAXONOMY_VERSION),
  maxRoots: z.literal(MAX_ROOTS),
  maxChildrenPerRoot: z.literal(MAX_CHILDREN_PER_ROOT),
  maxNodesPerImage: z.literal(MAX_NODES_PER_IMAGE),
  roots: z.array(rootNode).min(1).max(MAX_ROOTS),
}).superRefine((doc, ctx) => {
  if (!uniqueIds(doc.roots)) {
    ctx.addIssue({ code: 'custom', path: ['roots'], message: 'Duplicate root IDs.' })
  }
  const terminals = doc.roots.filter(root => root.terminal === true)
  if (terminals.length > 1) {
    ctx.addIssue({ code: 'custom', path: ['roots'], message: 'At most one root may be terminal.' })
  }
  for (const root of doc.roots) validateRoot(root, ctx)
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
