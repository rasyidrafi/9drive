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
  // AND keeps the media-kind OR and every other file filter authoritative.
  const filter: Prisma.FileWhereInput = evidence.size
    ? { AND: [{ OR: [name, { id: { in: [...evidence.keys()] } }] }] }
    : name
  return { filter, evidence }
}
