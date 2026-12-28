import { z } from 'zod'
import { groupingContract, groupingScope, sameGroupingScope } from '../people-remote-contract.js'
import { getProfile } from '../profile-catalog.js'
import { matchingVector } from './policy.js'

export const LINKAGE_LIMIT = 2048
export const LINKAGE_BYTES = 131_072
export const LINKAGE_THRESHOLD = 0.42
const index = z.int().nonnegative().lt(LINKAGE_LIMIT)
const edge = z.tuple([index, index])
const node = z.strictObject({ fixed: z.boolean(), vectors: z.array(z.array(z.number())).min(1).max(LINKAGE_LIMIT) })
const request = z.strictObject({ scope: groupingScope, nodes: z.array(node).max(LINKAGE_LIMIT), blocked: z.array(edge) })
export const linkageReply = z.strictObject({ scope: groupingScope, joins: z.array(edge).max(LINKAGE_LIMIT) })
export type LinkageRequest = z.infer<typeof request>
export type Join = z.infer<typeof edge>

export function parseLinkage(value: unknown): LinkageRequest {
  const data = request.parse(value)
  const { scope, nodes, blocked } = data
  const dimension = getProfile(scope.profileId)?.dimension
  const vectors = nodes.flatMap(item => item.vectors)
  if (dimension === undefined || !sameGroupingScope(scope, { ...groupingContract(scope.profileId), snapshot: scope.snapshot }) ||
      vectors.length > LINKAGE_LIMIT || !vectors.every(vector => matchingVector(vector, dimension)) ||
      blocked.some(([first, other]) => first >= other || other >= nodes.length)) throw new Error('Invalid linkage evidence')
  return data
}

export function entry<T>(values: { at: (offset: number) => T | undefined }, offset: number): T {
  const value = values.at(offset)
  if (offset < 0 || value === undefined) throw new RangeError('Invalid linkage index')
  return value
}

// WHY: A dot product of unnormalized centroids is precisely the mean of all cross-pair cosines.
export function centroid(vectors: number[][]) {
  const items = vectors.map(vector => ({ vector, length: Math.hypot(...vector) }))
  return Float64Array.from(vectors[0], (initial, pos) => {
    if (!Number.isFinite(initial)) throw new Error('Invalid linkage component')
    return items.reduce((sum, { vector, length }) => sum + entry(vector, pos) / length, 0) / vectors.length
  })
}

export function dot(first: Float64Array, other: Float64Array) {
  let score = 0
  for (let pos = 0; pos < first.length; pos++) score += first[pos] * other[pos]
  return score
}

const BLOCK = -2
type Row = { scores: Float64Array; weight: number; nearest: number }

function rescan(row: Row) {
  let max = -Infinity
  for (let pos = 0; pos < row.scores.length; pos++) {
    const score = row.scores[pos]
    if (score > max) {
      max = score
      row.nearest = pos
    }
  }
}

class Matrix {
  readonly rows: Row[]

  constructor({ nodes, blocked }: LinkageRequest, signal: AbortSignal) {
    const centers = nodes.map(item => centroid(item.vectors))
    this.rows = nodes.map(item => ({ scores: new Float64Array(nodes.length).fill(BLOCK), weight: item.vectors.length, nearest: 0 }))
    for (const [pos, first] of centers.entries()) {
      signal.throwIfAborted()
      for (let peer = 0; peer < pos; peer++) {
        if (entry(nodes, pos).fixed && entry(nodes, peer).fixed) continue
        this.write([pos, peer], dot(first, entry(centers, peer)))
      }
    }
    for (const pair of blocked) this.write(pair, BLOCK)
    for (const row of this.rows) rescan(row)
  }

  write([pos, peer]: Join, value: number) {
    entry(this.rows, pos).scores[peer] = value
    entry(this.rows, peer).scores[pos] = value
  }

  next(): Join | undefined {
    let score = -Infinity
    let best: Join | undefined
    for (const [pos, row] of this.rows.entries()) {
      const value = entry(row.scores, row.nearest)
      if (value > score) {
        score = value
        best = [pos, row.nearest]
      }
    }
    return score >= LINKAGE_THRESHOLD ? best : undefined
  }

  merge([first, other]: Join) {
    const left = entry(this.rows, first), right = entry(this.rows, other)
    for (const [pos, row] of this.rows.entries()) {
      const prev = entry(row.scores, first), next = entry(row.scores, other)
      this.write([pos, first], prev === BLOCK || next === BLOCK ? BLOCK :
        (prev * left.weight + next * right.weight) / (left.weight + right.weight))
      this.write([pos, other], BLOCK)
    }
    left.weight += right.weight
    // WHY: An average cannot improve on both endpoints, so only invalidated maxima need a rescan.
    for (const row of this.rows) {
      if (row === left || row === right || row.nearest === first || row.nearest === other) rescan(row)
    }
  }
}

export function linkage(input: LinkageRequest, signal: AbortSignal): Join[] {
  const matrix = new Matrix(input, signal)
  const joins: Join[] = []
  for (let pair = matrix.next(); pair; pair = matrix.next()) {
    signal.throwIfAborted()
    joins.push(pair)
    matrix.merge(pair)
  }
  return joins
}
