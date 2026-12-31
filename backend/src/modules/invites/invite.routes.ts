import { Router } from 'express'
import { z } from 'zod'
import { prisma } from '../../config/prisma.js'
import { type AuthRequest, authenticatedUser, requireAuth } from '../../middleware/auth.middleware.js'
import { HTTP } from '../../utils/http-status.js'
import { withInviteAcceptanceTransaction } from './invite-acceptance.js'
import { inviteListQuery, inviteUserSelect, listInvites, resolveTargets, serializeInvite } from './invite-listing.js'

export const inviteRouter = Router()
inviteRouter.use(requireAuth)

const inviteSchema = z.object({ email: z.string().email(), role: z.enum(['viewer', 'editor']).default('viewer'), targetType: z.enum(['file', 'folder']), targetId: z.string().min(1) })

async function assertTargetOwner(input: { userId: string; target: { type: string; id: string } }) {
  const { userId, target } = input
  if (target.type === 'file') return await prisma.file.findFirstOrThrow({ where: { id: target.id, userId, status: 'active' } })
  return await prisma.folder.findFirstOrThrow({ where: { id: target.id, userId, deletedAt: null } })
}

inviteRouter.get('/', async (req: AuthRequest, res) => {
  const query = inviteListQuery.parse(req.query)
  return res.json(await listInvites(authenticatedUser(req).id, query))
})

inviteRouter.post('/', async (req: AuthRequest, res) => {
  const { email: recipient, targetType, targetId, role } = inviteSchema.parse(req.body)
  const email = recipient.trim().toLowerCase()
  const { id: inviterId } = authenticatedUser(req)
  const inviter = await prisma.user.findUniqueOrThrow({ where: { id: inviterId }, select: { email: true } })
  if (email === inviter.email.toLowerCase()) return res.status(HTTP.BAD_REQUEST).json({ code: 'INVITE_SELF_NOT_ALLOWED', message: 'You cannot invite yourself.' })
  await assertTargetOwner({ userId: inviterId, target: { type: targetType, id: targetId } })

  const { invite, existingUser } = await withInviteAcceptanceTransaction(async (tx) => {
    const existingUser = await tx.user.findUnique({ where: { email }, select: inviteUserSelect })
    const target = { inviterId, inviteeEmail: email, targetType, targetId }
    const state = { role, status: existingUser ? 'accepted' : 'pending', acceptedAt: existingUser ? new Date() : null }
    const invite = await tx.workspaceInvite.upsert({
      where: { inviterId_inviteeEmail_targetType_targetId: target },
      create: { ...target, ...state },
      update: { ...state, revokedAt: null },
    })
    return { invite, existingUser }
  })
  const targets = await resolveTargets([invite])
  return res.status(HTTP.CREATED).json({ invite: serializeInvite({ invite, targets, user: existingUser }) })
})

inviteRouter.delete('/:id', async (req: AuthRequest, res) => {
  const result = await prisma.workspaceInvite.updateMany({ where: { id: String(req.params.id), inviterId: authenticatedUser(req).id, revokedAt: null }, data: { status: 'revoked', revokedAt: new Date() } })
  if (result.count === 0) return res.status(HTTP.NOT_FOUND).json({ code: 'INVITE_NOT_FOUND', message: 'Invite not found.' })
  return res.json({ status: 'ok' })
})
