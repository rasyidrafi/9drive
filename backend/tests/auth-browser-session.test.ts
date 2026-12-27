import { onTestFinished, test } from 'bun:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import express from 'express'

const origin = 'https://drive.example.test'
Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@127.0.0.1:1/test', FRONTEND_URL: origin,
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})

const { prisma }: typeof import('../src/config/prisma.js') = require('../src/config/prisma.js')
const { authRouter }: typeof import('../src/modules/auth/auth.routes.js') = require('../src/modules/auth/auth.routes.js')
const { errorMiddleware }: typeof import('../src/middleware/error.middleware.js') = require('../src/middleware/error.middleware.js')
const { hashToken }: typeof import('../src/utils/crypto.js') = require('../src/utils/crypto.js')
const { hashPassword }: typeof import('../src/utils/password.js') = require('../src/utils/password.js')

test('browser refresh requires trusted origin, matching session and cookie; legacy refresh still uses JSON', async () => {
  const password = 'test-password'
  const user = { id: 'user-1', email: 'user@example.test', name: 'Test', role: 'USER', passwordHash: await hashPassword(password) }
  const session = { id: 'session-1', userId: user.id }
  let savedHash: string | undefined
  let revoked = false
  const restore = [
    [prisma.user, 'findUnique'], [prisma.userSession, 'create'], [prisma.userSession, 'findFirst'],
  ] as const
  const originals = restore.map(([target, key]) => Reflect.get(target, key))
  onTestFinished(() => { restore.forEach(([target, key], index) => Reflect.set(target, key, originals[index])) })
  Reflect.set(prisma.user, 'findUnique', async () => user)
  Reflect.set(prisma.userSession, 'create', async ({ data }: { data: { refreshTokenHash: string } }) => {
    savedHash = data.refreshTokenHash
    return session
  })
  Reflect.set(prisma.userSession, 'findFirst', async ({ where }: { where: { id?: string; refreshTokenHash: string; revokedAt: null; expiresAt: { gt: Date } } }) => {
    assert.equal(where.revokedAt, null)
    assert.ok(where.expiresAt.gt instanceof Date)
    return !revoked && savedHash === where.refreshTokenHash && (where.id === undefined || where.id.toLowerCase() === session.id) ? session : null
  })

  const app = express()
  app.use(express.json(), authRouter, errorMiddleware)
  const server = app.listen(0, '127.0.0.1')
  onTestFinished(() => { server.close() })
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const post = (path: string, options: { body: object; headers?: Record<string, string> }) => fetch(`http://127.0.0.1:${address.port}${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...options.headers }, body: JSON.stringify(options.body),
  })
  const body = { email: user.email, password }
  const browser = { Origin: origin, 'X-9drive-Browser': '1' }
  const login = await post('/login', { body, headers: browser })
  assert.equal(login.status, 200)
  const loginBody = await login.json() as object
  assert.deepEqual(Object.keys(loginBody).sort(), ['accessToken', 'sessionId', 'user'])
  assert.equal(Reflect.get(loginBody, 'sessionId'), session.id)
  const setCookie = login.headers.get('set-cookie') ?? ''
  assert.match(setCookie, /^__Host-9drive-refresh=[\w-]+;/)
  for (const attr of ['HttpOnly', 'SameSite=Strict', 'Path=/', 'Secure', 'Expires=']) assert.ok(setCookie.includes(attr))
  assert.doesNotMatch(setCookie, /Domain=/i)
  const cookie = setCookie.split(';')[0] ?? ''
  const headers = { ...browser, Cookie: cookie }
  const refresh = (sessionId: string) => post('/refresh', { body: { sessionId }, headers })

  const refreshed = await refresh(session.id)
  assert.equal(refreshed.status, 200)
  assert.deepEqual(Object.keys(await refreshed.json() as object), ['accessToken'])
  assert.equal(refreshed.headers.get('set-cookie'), null)
  for (const wrong of ['replacement-session', session.id.toUpperCase()]) assert.equal((await refresh(wrong)).status, 401)
  assert.equal((await post('/refresh', { body: { sessionId: session.id }, headers: browser })).status, 401)
  assert.equal((await post('/refresh', { body: { sessionId: session.id }, headers: { Cookie: cookie } })).status, 400)
  assert.equal((await post('/refresh', { body: { sessionId: session.id }, headers: { ...headers, Origin: 'https://other.example.test' } })).status, 403)
  assert.equal((await post('/login', { body, headers: { 'X-9drive-Browser': '1' } })).status, 403)
  revoked = true
  assert.equal((await refresh(session.id)).status, 401)
  revoked = false

  const legacy = await post('/login', { body })
  assert.equal(legacy.status, 200)
  assert.equal(legacy.headers.get('set-cookie'), null)
  const legacyBody = await legacy.json() as { refreshToken: string }
  assert.deepEqual(Object.keys(legacyBody).sort(), ['accessToken', 'refreshToken', 'user'])
  assert.equal(savedHash, hashToken(legacyBody.refreshToken))
  assert.equal((await post('/refresh', { body: { refreshToken: legacyBody.refreshToken } })).status, 200)
})
