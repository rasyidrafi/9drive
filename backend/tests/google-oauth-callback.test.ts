import { onTestFinished, test } from 'bun:test'
import assert from 'node:assert/strict'

Object.assign(process.env, {
  DATABASE_URL: 'mysql://fixture:fixture@127.0.0.1:1/unused', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})

const { prisma } = require('../src/config/prisma.js') as typeof import('../src/config/prisma.js')
const { consumeGoogleHandoff, handleGoogleCallback, OAUTH_STATE_TTL_MS } = require('../src/modules/google/oauth-callback.js') as typeof import('../src/modules/google/oauth-callback.js')
const { encryptText, hashToken } = require('../src/utils/crypto.js') as typeof import('../src/utils/crypto.js')

const query = { state: 'fixture-state', code: 'fixture-code' }
const expired = new Date(0)
const future = new Date(Date.now() + OAUTH_STATE_TTL_MS)
const login = { flow: 'login', usedAt: null, expiresAt: future, userId: null }

test('OAuth state lifetime stays at ten minutes', () => {
  assert.equal(OAUTH_STATE_TTL_MS, 10 * 60 * 1000)
})

for (const [scenario, state, endpoint] of [
  ['expired', { ...login, expiresAt: expired }, 'login'],
  ['already used', { ...login, usedAt: expired }, 'connected-accounts'],
  ['wrong endpoint', { ...login, flow: 'connect', userId: 'owner' }, 'login'],
  ['no connection owner', { ...login, flow: 'connect' }, 'connected-accounts'],
  ['unknown flow', { ...login, flow: 'other' }, 'connected-accounts'],
] as const) {
  test(`OAuth rejects ${scenario} before requesting provider credentials`, async () => {
    const delegate = prisma.oauthState
    const previous = delegate.findUniqueOrThrow
    onTestFinished(() => { Reflect.set(delegate, 'findUniqueOrThrow', previous) })
    Reflect.set(delegate, 'findUniqueOrThrow', async ({ where }: { where: { stateHash: string } }) => {
      assert.deepEqual(where, { stateHash: hashToken(query.state) })
      return {
        ...state,
        get providerConfig() { throw new Error('must reject before accessing credentials') },
      }
    })
    await assert.rejects(handleGoogleCallback(query, endpoint), { status: 400, code: 'GOOGLE_OAUTH_STATE_INVALID' })
  })
}

const { Prisma } = require('@prisma/client') as typeof import('@prisma/client')
const { google } = require('../src/modules/google/google-sdk.js') as typeof import('../src/modules/google/google-sdk.js')

function substitute(target: object, method: string, mock: unknown) {
  const original = Reflect.get(target, method)
  Reflect.set(target, method, mock)
  onTestFinished(() => { Reflect.set(target, method, original) })
}

test('only one exchange can consume a fresh Google handoff', async () => {
  let claimed = false
  const session = { id: 'handoff', userId: 'owner', user: { id: 'owner' } }
  substitute(prisma.authHandoff, 'update', async ({ where, data, include }: {
    where: object; data: { usedAt: Date }; include: object
  }) => {
    assert.ok(data.usedAt instanceof Date)
    assert.deepEqual(where, { tokenHash: hashToken('single-use'), usedAt: null, expiresAt: { gt: data.usedAt } })
    assert.deepEqual(include, { user: true })
    if (claimed) throw new Prisma.PrismaClientKnownRequestError('No row matched', { code: 'P2025', clientVersion: 'fixture' })
    claimed = true
    return session
  })
  const results = await Promise.all([consumeGoogleHandoff('single-use'), consumeGoogleHandoff('single-use')])
  assert.deepEqual(results, [session, null])
})

test('handoff database failures do not become invalid credentials', async () => {
  const failure = new Error('database unavailable')
  substitute(prisma.authHandoff, 'update', async () => { throw failure })
  await assert.rejects(consumeGoogleHandoff('unavailable'), error => error === failure)
})

test('a callback losing the state claim cannot write a connected account', async () => {
  const state = {
    ...login, id: 'state', flow: 'connect', userId: 'owner', providerConfigId: 'config',
    providerConfig: { clientIdEncrypted: encryptText('client'), clientSecretEncrypted: encryptText('secret'), scopes: [] },
  }
  substitute(prisma.oauthState, 'findUniqueOrThrow', async () => state)
  substitute(google.auth, 'OAuth2', class {
    async getToken() { return { tokens: { access_token: 'access', refresh_token: 'refresh' } } }
    setCredentials() { return undefined }
  })
  substitute(google, 'oauth2', () => ({ userinfo: { get: async () => ({ data: { id: 'account', email: 'test@example.invalid' } }) } }))
  let claims = 0
  substitute(prisma.oauthState, 'updateMany', async ({ where, data }: { where: object; data: { usedAt: Date } }) => {
    assert.ok(data.usedAt instanceof Date)
    assert.deepEqual(where, { id: 'state', flow: 'connect', userId: 'owner', providerConfigId: 'config', usedAt: null, expiresAt: { gt: data.usedAt } })
    claims += 1
    return { count: 0 }
  })
  substitute(prisma.connectedAccount, 'upsert', () => assert.fail('lost claim must not alter account'))
  await assert.rejects(handleGoogleCallback(query, 'connected-accounts'), { status: 400, code: 'GOOGLE_OAUTH_STATE_INVALID' })
  assert.equal(claims, 1)
})
