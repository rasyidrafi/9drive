import { S3Client } from '@aws-sdk/client-s3'
import { S3RequestPresigner } from '@aws-sdk/s3-request-presigner'
import type { IncomingMessage } from 'node:http'

const fixture = new S3Client({ region: 'us-east-1', forcePathStyle: true,
  credentials: { accessKeyId: 'fixture', secretAccessKey: 'fixture' } })
const presigner = new S3RequestPresigner(fixture.config)
const signatureFields = new Set(['X-Amz-Algorithm', 'X-Amz-Credential', 'X-Amz-Date', 'X-Amz-Expires',
  'X-Amz-SignedHeaders', 'X-Amz-Signature', 'X-Amz-Content-Sha256'])

// Recreate the presign from the request that reached the HTTPS fixture, including its actual signed headers.
export async function validFixturePresign(req: IncomingMessage, url: URL): Promise<boolean> {
  const { searchParams } = url
  if (!['GET', 'PUT'].includes(req.method ?? '') || !req.headers.host?.startsWith('127.0.0.1:')) return false
  if (new Set(searchParams.keys()).size !== searchParams.size) return false
  const time = searchParams.get('X-Amz-Date') ?? ''
  const expiresIn = Number(searchParams.get('X-Amz-Expires'))
  if (!/^\d{8}T\d{6}Z$/.test(time) || !Number.isInteger(expiresIn) || expiresIn < 1 || expiresIn > 900) return false
  const signingDate = new Date(time.replace(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/, '$1-$2-$3T$4:$5:$6Z'))
  if (!Number.isFinite(signingDate.getTime()) || signingDate.getTime() > Date.now() ||
      Date.now() >= signingDate.getTime() + expiresIn * 1000) return false
  const signed = (searchParams.get('X-Amz-SignedHeaders') ?? '').split(';')
  if (!signed.includes('host')) return false
  const headers: Record<string, string> = Object.create(null)
  for (const name of signed) {
    const value = req.headers[name]
    if (typeof value !== 'string') return false
    headers[name] = value
  }
  const query = Object.fromEntries([...searchParams].filter(([name]) => !signatureFields.has(name)))
  const expected = await presigner.presign({ protocol: 'https:', hostname: '127.0.0.1', port: Number(req.headers.host.split(':')[1]),
    method: req.method!, path: url.pathname, headers, query }, { expiresIn, signingDate,
    signableHeaders: new Set(signed), unhoistableHeaders: new Set(signed) })
  return [...signatureFields].every(field => expected.query?.[field] === searchParams.get(field))
}
