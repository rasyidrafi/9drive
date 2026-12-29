import { z } from 'zod'
import { actionSchema } from './actions.js'

export type PeopleCard = {
  id: string
  kind: 'identity' | 'cluster'
  identityId: string | null
  profileIds: string[]
  clusterIds: string[]
  name: string | null
  hidden: boolean
  provisional: boolean
  manualCover: boolean
  coverId: string | null
  photoCount: number
}

const id = z.uuid()
const profile = z.string().regex(/^[a-f0-9]{64}$/)
export const revision = z.int().nonnegative()
export const scopeAction = z.discriminatedUnion('scope', [
  z.strictObject({ scope: z.literal('all'), revision }),
  z.strictObject({ scope: z.literal('profile'), revision, profileId: profile }),
])

const linkSelection = z.strictObject({ clusterId: id, identityId: id })
export const linkPreviewRequest = linkSelection.extend({ revision })

export const peopleAction = z.union([actionSchema, z.discriminatedUnion('type', [
  linkSelection.extend({ type: z.literal('link') }),
  z.strictObject({ type: z.literal('unlink'), clusterId: id, revealHidden: z.boolean().optional() }),
])])
export type PeopleAction = z.infer<typeof peopleAction>

export const MAX_NAME_SEARCH_LENGTH = 191
const MAX_PAGE_SIZE = 100
const DEFAULT_PAGE_SIZE = 40

const page = {
  offset: z.coerce.number().int().min(0).default(0),
  limit: z.coerce.number().int().min(1).max(MAX_PAGE_SIZE).default(DEFAULT_PAGE_SIZE),
  revision: z.coerce.number().int().nonnegative().optional(),
}
export const peopleQuery = z.strictObject({
  ...page, mode: z.enum(['unified', 'byProfile']).default('unified'),
  profileId: profile.optional(), hidden: z.enum(['0', '1']).default('0'),
}).refine(query => query.mode !== 'byProfile' || query.profileId !== undefined)

export const facesQuery = z.strictObject({
  ...page, view: z.enum(['person', 'identity', 'review', 'unassigned', 'ignored']),
  personId: id.optional(), profileId: profile.optional(), frames: z.literal('1').optional(),
}).refine(query => (query.view === 'person' || query.view === 'identity') === (query.personId !== undefined))
  .refine(query => query.frames === undefined || query.view === 'person' || query.view === 'identity')

export const detachedQuery = z.strictObject({
  'q': z.string().max(MAX_NAME_SEARCH_LENGTH),
  offset: z.int().nonnegative(),
  limit: z.int().min(1).max(MAX_PAGE_SIZE),
  revision: revision.optional(),
})

export const detachedDelete = z.strictObject({ revision, identityId: id })
