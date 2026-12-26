import { HTTP } from '../../utils/http-status.js'
import { Router } from 'express'
import { z } from 'zod'
import { prisma } from '../../config/prisma.js'
import { requireAuth, authenticatedUser, type AuthRequest } from '../../middleware/auth.middleware.js'

export const inviteRouter = Router()
inviteRouter.use(requireAuth)

const emptyTargetId = ''

const inviteSchema = z.object({ email: z.string().email(), role: z.enum(['viewer', 'editor']).default('viewer'), targetType: z.enum(['file', 'folder']), targetId: z.string().min(1) })

type InviteRecord = { id: string; inviterId: string; inviteeEmail: string; targetType: string; targetId: string; role: string; status: string; revokedAt: Date | null; acceptedAt: Date | null; createdAt: Date; updatedAt: Date }
type TargetRecord = { id: string; name: string; type: 'file' | 'folder'; mimeType?: string; sizeBytes?: string; folderId?: string | null }
type InviteUser = { id: string; name: string; email: string }

async function assertTargetOwner(input: { userId: string; target: { type: string; id: string } }) {
  const { userId, target } = input
  if (target.type === 'file') return await prisma.file.findFirstOrThrow({ where: { id: target.id, userId, status: 'active' } })
  return await prisma.folder.findFirstOrThrow({ where: { id: target.id, userId, deletedAt: null } })
}

async function resolveTargets(invites: InviteRecord[]) {
  const fileIds = invites.filter((invite) => invite.targetType === 'file').map((invite) => invite.targetId)
  const folderIds = invites.filter((invite) => invite.targetType === 'folder').map((invite) => invite.targetId)
  const [files, folders] = await Promise.all([
    prisma.file.findMany({ where: { id: { in: fileIds }, status: 'active' }, select: { id: true, name: true, mimeType: true, sizeBytes: true, folderId: true } }),
    prisma.folder.findMany({ where: { id: { in: folderIds }, deletedAt: null }, select: { id: true, name: true } }),
  ])
  const targets = new Map<string, TargetRecord>()
  for (const file of files) targets.set(`file:${file.id}`, { id: file.id, name: file.name, type: 'file', mimeType: file.mimeType, sizeBytes: file.sizeBytes.toString(), folderId: file.folderId })
  for (const folder of folders) targets.set(`folder:${folder.id}`, { id: folder.id, name: folder.name, type: 'folder' })
  return targets
}

function serializeInvite(input: { invite: InviteRecord; target: TargetRecord | null; user?: InviteUser | null }) {
  const { invite, target, user } = input
  return {
    id: invite.id,
    email: invite.inviteeEmail,
    role: invite.role,
    status: invite.status,
    targetType: invite.targetType,
    targetId: invite.targetId,
    target,
    revokedAt: invite.revokedAt?.toISOString() ?? null,
    acceptedAt: invite.acceptedAt?.toISOString() ?? null,
    createdAt: invite.createdAt.toISOString(),
    updatedAt: invite.updatedAt.toISOString(),
    user: user ?? null,
  }
}

inviteRouter.get('/', async (req: AuthRequest, res) => {
  const me = await prisma.user.findUniqueOrThrow({ where: { id: authenticatedUser(req).id }, select: { email: true } })
  const [sent, received] = await Promise.all([
    prisma.workspaceInvite.findMany({ where: { inviterId: authenticatedUser(req).id, revokedAt: null, targetId: { not: emptyTargetId } }, orderBy: { createdAt: 'desc' } }),
    prisma.workspaceInvite.findMany({ where: { inviteeEmail: me.email, revokedAt: null, targetId: { not: emptyTargetId } }, orderBy: { createdAt: 'desc' } }),
  ])
  const allInvites = [...sent, ...received]
  const emails = [...new Set(sent.map((invite) => invite.inviteeEmail))]
  const users = await prisma.user.findMany({ where: { email: { in: emails } }, select: { id: true, name: true, email: true } })
  const userByEmail = new Map(users.map((user) => [user.email, user]))
  const acceptedInvites = sent.filter((invite) => invite.status === 'pending' && userByEmail.has(invite.inviteeEmail))
  if (acceptedInvites.length > 0) await prisma.workspaceInvite.updateMany({ where: { id: { in: acceptedInvites.map((invite) => invite.id) } }, data: { status: 'accepted', acceptedAt: new Date() } })
  const targetByKey = await resolveTargets(allInvites)
  const toSentInvite = (invite: InviteRecord) => serializeInvite({
    invite: { ...invite, status: userByEmail.has(invite.inviteeEmail) ? 'accepted' : invite.status, acceptedAt: userByEmail.has(invite.inviteeEmail) ? invite.acceptedAt ?? new Date() : invite.acceptedAt },
    target: targetByKey.get(`${invite.targetType}:${invite.targetId}`) ?? null,
    user: userByEmail.get(invite.inviteeEmail),
  })
  const sentInvites = sent.map(toSentInvite)
  const receivedInvites = received.map((invite) => serializeInvite({ invite, target: targetByKey.get(`${invite.targetType}:${invite.targetId}`) ?? null }))
  return res.json({ sent: sentInvites, received: receivedInvites, invites: sentInvites })
})

inviteRouter.post('/', async (req: AuthRequest, res) => {
  const body = inviteSchema.parse(req.body)
  const email = body.email.trim().toLowerCase()
  const inviter = await prisma.user.findUniqueOrThrow({ where: { id: authenticatedUser(req).id }, select: { email: true } })
  if (email === inviter.email) return res.status(HTTP.BAD_REQUEST).json({ code: 'INVITE_SELF_NOT_ALLOWED', message: 'You cannot invite yourself.' })
  await assertTargetOwner({ userId: authenticatedUser(req).id, target: { type: body.targetType, id: body.targetId } })
  const existingUser = await prisma.user.findUnique({ where: { email }, select: { id: true, name: true, email: true } })
  const invite = await prisma.workspaceInvite.upsert({
    where: { inviterId_inviteeEmail_targetType_targetId: { inviterId: authenticatedUser(req).id, inviteeEmail: email, targetType: body.targetType, targetId: body.targetId } },
    create: { inviterId: authenticatedUser(req).id, inviteeEmail: email, role: body.role, targetType: body.targetType, targetId: body.targetId, status: existingUser ? 'accepted' : 'pending', acceptedAt: existingUser ? new Date() : null },
    update: { role: body.role, status: existingUser ? 'accepted' : 'pending', acceptedAt: existingUser ? new Date() : null, revokedAt: null },
  })
  const targetByKey = await resolveTargets([invite])
  return res.status(HTTP.CREATED).json({ invite: serializeInvite({ invite, target: targetByKey.get(`${invite.targetType}:${invite.targetId}`) ?? null, user: existingUser }) })
})

inviteRouter.delete('/:id', async (req: AuthRequest, res) => {
  const result = await prisma.workspaceInvite.updateMany({ where: { id: String(req.params.id), inviterId: authenticatedUser(req).id, revokedAt: null }, data: { status: 'revoked', revokedAt: new Date() } })
  if (result.count === 0) return res.status(HTTP.NOT_FOUND).json({ code: 'INVITE_NOT_FOUND', message: 'Invite not found.' })
  return res.json({ status: 'ok' })
})
