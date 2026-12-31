import { prisma } from '../../config/prisma.js'
import { env } from '../../config/env.js'
import { randomToken } from '../../utils/crypto.js'
import { hashPassword } from '../../utils/password.js'
import { createUserWithInviteAcceptance } from '../invites/invite-acceptance.js'

export type UserRole = 'admin' | 'user'

const placeholderPasswordTokenBytes = 32

async function hasNoUsers() {
  const userCount = await prisma.user.count()
  return userCount === 0
}

// WHY: The first account can always be created so a fresh install can be set up, even when ALLOW_REGISTRATION=false.
export async function isRegistrationOpen() {
  if (env.ALLOW_REGISTRATION) return true
  return await hasNoUsers()
}

// WHY: Only the very first account becomes admin; existing installs promote the oldest account via the user_roles migration, then use `bun run user:set-role`.
export async function roleForNewUser(): Promise<UserRole> {
  const noUsers = await hasNoUsers()
  return noUsers ? 'admin' : 'user'
}

// WHY: Google sign-in for an existing email logs into that account; a new email only creates an account while registration is open, otherwise null.
export async function findOrCreateGoogleUser(email: string, name: string) {
  const existing = await prisma.user.findUnique({ where: { email } })
  if (existing !== null) return await prisma.user.update({ where: { id: existing.id }, data: { name } })
  if (!(await isRegistrationOpen())) return null
  const passwordHash = await hashPassword(randomToken(placeholderPasswordTokenBytes))
  const role = await roleForNewUser()
  return await createUserWithInviteAcceptance({ email, name, passwordHash, role })
}
