import type { Prisma } from '@prisma/client'

type EvidenceSearch = (owner: string, term: string) => Promise<Map<string, string[]>>
let evidenceSearch: EvidenceSearch | undefined
let evidenceQuery: ((owner: string, term: string) => Prisma.Sql) | undefined

export function galleryEvidence(owner: string, term: string) {
  return evidenceQuery?.(owner, term.normalize('NFC'))
}

export function installEvidenceSearch(search: EvidenceSearch, query: typeof evidenceQuery) {
  evidenceQuery = query
  evidenceSearch = search
}

export async function fileSearch(owner: string, term: string) {
  const evidence = await evidenceSearch?.(owner, term.normalize('NFC')) ?? new Map<string, string[]>()
  const name = { name: { contains: term } }
  // WHY: Nest the search OR under AND so it cannot override the caller's owner or media filters.
  const filter: Prisma.FileWhereInput = evidence.size > 0
    ? { AND: [{ OR: [name, { id: { in: [...evidence.keys()] } }] }] }
    : name
  return { filter, evidence }
}
