import { test } from 'node:test'
import assert from 'node:assert/strict'
Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@localhost/test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})
const { prisma } = require('../src/config/prisma.js')
const { commitGoogleSession } = require('../src/modules/uploads/google-session.js')

test('a recovered Google completion is published once, never without metadata', async () => {
  const session = { id: 'session', userId: 'owner', folderId: 'folder', fileName: 'photo.jpg', mimeType: 'image/jpeg', sizeBytes: 42n, status: 'google_busy', s3UpdatedAt: new Date() }
  let file: any = null
  let writes = 0
  Reflect.set(prisma, '$transaction', async (run: Function) => run({
    uploadSession: { updateMany: async ({ where }: any) => {
      assert.deepEqual(where, { id: 'session', userId: 'owner', targetConnectedAccountId: 'account', status: 'google_busy', s3UpdatedAt: session.s3UpdatedAt })
      return { count: file ? 0 : 1 }
    }, findFirst: async () => ({ status: file ? 'completed' : 'google_busy' }) },
    file: {
      findFirst: async ({ where }: any) => {
        assert.deepEqual(where, { userId: 'owner', connectedAccountId: 'account', provider: 'google_drive', providerFileId: 'object' })
        return file
      },
      create: async ({ data }: any) => { writes++; file = data; return file },
    },
  }))
  await assert.rejects(commitGoogleSession(session, { accountId: 'account', response: Response.json({}) }), { code: 'UPLOAD_METADATA_MISSING' })
  assert.equal(writes, 0)
  const complete = () => commitGoogleSession(session, { accountId: 'account', response: Response.json({ id: 'object' }) })
  assert.equal((await complete()).first, true)
  assert.equal((await complete()).first, false)
  assert.equal(writes, 1)
  assert.equal(file.folderId, 'folder')
  assert.equal(file.name, session.fileName)
  assert.equal(file.sizeBytes, session.sizeBytes)
})
