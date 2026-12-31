import type { Prisma, WorkspaceInvite } from '@prisma/client'
import { z } from 'zod'
import { prisma } from '../../config/prisma.js'

export const emptyTargetId = ''
const invitePageSize = 50
const cursorLength = 61

const cursorParts = z.tuple([z.iso.datetime({ precision: 3 }), z.uuid()])
const inviteCursor = z.string().length(cursorLength).transform((value, ctx) => {
  const parsed = cursorParts.safeParse(value.split('~'))
  if (!parsed.success) {
    ctx.addIssue({ code: 'custom', message: 'Invalid invitation cursor.' })
    return z.NEVER
  }
  return { createdAt: new Date(parsed.data[0]), id: parsed.data[1] }
})

export const inviteListQuery = z.object({
  direction: z.enum(['sent', 'received']).optional(),
  sentCursor: inviteCursor.optional(),
  receivedCursor: inviteCursor.optional(),
})

type Cursor = z.output<typeof inviteCursor>
type TargetRecord = { id: string; name: string; type: 'file' | 'folder'; mimeType?: string; sizeBytes?: string; folderId?: string | null }
type InviteUser = { id: string; name: string; email: string }

async function loadPage(scope: { inviterId: string } | { inviteeEmail: string }, cursor: Cursor | undefined) {
  const rows = await prisma.workspaceInvite.findMany({
    where: {
      ...scope,
      revokedAt: null,
      targetId: { not: emptyTargetId },
      ...(cursor === undefined ? {} : {
        OR: [{ createdAt: { lt: cursor.createdAt } }, { createdAt: cursor.createdAt, id: { lt: cursor.id } }],
      }),
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: invitePageSize + 1,
  })
  const invites = rows.slice(0, invitePageSize)
  const last = invites.at(-1)
  const nextCursor = rows.length > invites.length && last !== undefined
    ? `${last.createdAt.toISOString()}~${last.id}` : null
  return { invites, nextCursor }
}

const emptyPage = { invites: [], nextCursor: null }

function targetKey(type: string, { id, userId }: { id: string; userId: string }) {
  return `${type}:${id}:${userId}`
}

export async function resolveTargets(invites: WorkspaceInvite[]) {
  const fileScopes = new Map<string, { id: string; userId: string }>()
  const folderScopes = new Map<string, { id: string; userId: string }>()
  for (const { targetId, targetType, inviterId } of invites) {
    const scopes = targetType === 'file' ? fileScopes : targetType === 'folder' ? folderScopes : null
    const target = { id: targetId, userId: inviterId }
    scopes?.set(targetKey(targetType, target), target)
  }
  const [files, folders] = await Promise.all([
    fileScopes.size === 0 ? [] : prisma.file.findMany({ where: { OR: [...fileScopes.values()], status: 'active' }, select: { id: true, userId: true, name: true, mimeType: true, sizeBytes: true, folderId: true } }),
    folderScopes.size === 0 ? [] : prisma.folder.findMany({ where: { OR: [...folderScopes.values()], deletedAt: null }, select: { id: true, userId: true, name: true } }),
  ])
  const targets = new Map<string, TargetRecord>()
  for (const file of files) targets.set(targetKey('file', file), { id: file.id, name: file.name, type: 'file', mimeType: file.mimeType, sizeBytes: file.sizeBytes.toString(), folderId: file.folderId })
  for (const folder of folders) targets.set(targetKey('folder', folder), { id: folder.id, name: folder.name, type: 'folder' })
  return targets
}

export function serializeInvite({ invite, targets, user = null }: {
  invite: WorkspaceInvite
  targets: ReadonlyMap<string, TargetRecord>
  user?: InviteUser | null
}) {
  return {
    id: invite.id,
    email: invite.inviteeEmail,
    role: invite.role,
    status: invite.status,
    targetType: invite.targetType,
    targetId: invite.targetId,
    target: targets.get(targetKey(invite.targetType, { id: invite.targetId, userId: invite.inviterId })) ?? null,
    revokedAt: invite.revokedAt?.toISOString() ?? null,
    acceptedAt: invite.acceptedAt?.toISOString() ?? null,
    createdAt: invite.createdAt.toISOString(),
    updatedAt: invite.updatedAt.toISOString(),
    user,
  }
}

export const inviteUserSelect = { id: true, name: true, email: true } satisfies Prisma.UserSelect

export async function listInvites(userId: string, query: z.output<typeof inviteListQuery>) {
  const { direction, sentCursor, receivedCursor } = query
  const [sent, received] = await Promise.all([
    direction === 'received' ? emptyPage : loadPage({ inviterId: userId }, sentCursor),
    direction === 'sent' ? emptyPage : loadReceivedPage(userId, receivedCursor),
  ])
  const emails = [...new Set(sent.invites.map(({ inviteeEmail }) => inviteeEmail))]
  const [targets, users] = await Promise.all([
    resolveTargets([...sent.invites, ...received.invites]),
    emails.length === 0 ? [] : prisma.user.findMany({ where: { email: { in: emails } }, select: inviteUserSelect }),
  ])
  const userByEmail = new Map(users.map((user) => [user.email.toLowerCase(), user]))
  const sentInvites = sent.invites.map((invite) => serializeInvite({ invite, targets, user: userByEmail.get(invite.inviteeEmail.toLowerCase()) }))
  return {
    sent: sentInvites,
    received: received.invites.map((invite) => serializeInvite({ invite, targets })),
    invites: sentInvites,
    nextSentCursor: sent.nextCursor,
    nextReceivedCursor: received.nextCursor,
  }
}

async function loadReceivedPage(userId: string, cursor: Cursor | undefined) {
  const me = await prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { email: true } })
  return await loadPage({ inviteeEmail: me.email }, cursor)
}
