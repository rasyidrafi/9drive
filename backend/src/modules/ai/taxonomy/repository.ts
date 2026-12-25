import type { Prisma, PrismaClient } from '@prisma/client'
import { prisma } from '../../../config/prisma.js'
import { HttpError } from '../../../utils/http-error.js'
import { DEFAULT_TAXONOMY_V1 } from './seed.js'
import { parseTaxonomyDocument, type TaxonomyDocument } from './types.js'

type Db = PrismaClient | Prisma.TransactionClient

let seeding: Promise<void> | null = null

/**
 * Insert v1 once. Never updates an existing row: a version, once stored, is the
 * contract every job pinned to it was validated against. Safe under concurrent
 * replicas (unique PK + skipDuplicates) and concurrent calls (shared promise).
 */
export function ensureDefaultTaxonomy(): Promise<void> {
  seeding ??= (async () => {
    const doc = parseTaxonomyDocument(DEFAULT_TAXONOMY_V1)
    await prisma.aiLabelTaxonomy.createMany({
      data: [{ version: doc.version, document: doc as never }],
      skipDuplicates: true,
    })
  })().finally(() => { seeding = null })
  return seeding
}

async function findTaxonomy(db: Db, version?: number): Promise<TaxonomyDocument | null> {
  const row = version === undefined
    ? await db.aiLabelTaxonomy.findFirst({ orderBy: { version: 'desc' } })
    : await db.aiLabelTaxonomy.findUnique({ where: { version } })
  return row ? parseTaxonomyDocument(row.document) : null
}

/** Read a pinned version without seeding. Missing rows are a server inconsistency. */
export async function loadTaxonomy(version: number, db: Db = prisma): Promise<TaxonomyDocument> {
  const doc = await findTaxonomy(db, version)
  if (!doc) throw new HttpError(404, 'AI_TAXONOMY_NOT_FOUND', 'Classification taxonomy not found.')
  return doc
}

/**
 * Current = highest stored version, seeding v1 first when the table is empty
 * (cold start race). Callers pin the returned version when jobs are created.
 */
export async function loadCurrentTaxonomy(db: Db = prisma): Promise<TaxonomyDocument> {
  const existing = await findTaxonomy(db)
  if (existing) return existing
  await ensureDefaultTaxonomy()
  const seeded = await findTaxonomy(db)
  if (!seeded) throw new HttpError(404, 'AI_TAXONOMY_NOT_FOUND', 'Classification taxonomy not found.')
  return seeded
}

export async function listTaxonomyVersions(db: Db = prisma): Promise<number[]> {
  const rows = await db.aiLabelTaxonomy.findMany({ select: { version: true }, orderBy: { version: 'asc' } })
  return rows.map(row => row.version)
}
