import { createHash } from 'node:crypto'
import { z } from 'zod'
import { prisma } from '../config/prisma.js'
import { deleteS3Object } from '../modules/s3/s3.service.js'
import { hashToken, randomToken } from '../utils/crypto.js'

const configuredUrl = process.env.API_URL ?? ''
const apiUrl = configuredUrl === '' ? 'http://localhost:4000' : configuredUrl
const KEY_PREFIX_LENGTH = 16

function smokeUploadForm() {
  const content = Buffer.from('api upload smoke test')
  const form = new FormData()
  form.append(
    'filesMeta',
    JSON.stringify([
      {
        fieldName: 'file-0',
        fileName: 'api-upload-smoke.txt',
        mimeType: 'text/plain',
        sizeBytes: String(content.length),
        sha256: createHash('sha256').update(content).digest('hex'),
      },
    ]),
  )
  form.append('file-0', new Blob([content], { type: 'text/plain' }), 'api-upload-smoke.txt')
  return form
}

async function main() {
  const user = await prisma.user.findFirst({ select: { id: true } })
  if (!user) throw new Error('No user found. Register a user first.')

  const secret = `9d_live_${randomToken()}`
  const apiKey = await prisma.apiKey.create({
    data: {
      userId: user.id,
      name: 'API upload smoke test',
      keyPrefix: secret.slice(0, KEY_PREFIX_LENGTH),
      keyHash: hashToken(secret),
      scopes: ['files:upload'],
    },
  })

  try {
    const response = await fetch(`${apiUrl}/api/v1/uploads`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${secret}` },
      body: smokeUploadForm(),
    })
    if (!response.ok) throw new Error(`Upload failed: ${response.status}`)
    const data = z
      .object({ files: z.array(z.object({ id: z.string() })) })
      .parse(await response.json())
    for (const uploaded of data.files) {
      const file = await prisma.file.findUnique({
        where: { id: uploaded.id },
        include: { connectedAccount: true },
      })
      if (file?.provider === 's3') await deleteS3Object(file).catch(() => undefined)
      if (file)
        await prisma.file.update({
          where: { id: file.id },
          data: { status: 'deleted', deletedAt: new Date() },
        })
    }
    process.stdout.write(`Upload succeeded: ${data.files.length} file(s).\n`)
  } finally {
    await prisma.apiKey.update({
      where: { id: apiKey.id },
      data: { status: 'revoked', revokedAt: new Date() },
    })
  }
}

main()
  .catch(() => {
    console.error('API upload test failed')
    process.exitCode = 1
  })
  .finally(async () => {
    await prisma.$disconnect()
  })
