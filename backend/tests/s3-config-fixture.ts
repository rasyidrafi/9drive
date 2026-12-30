import type { S3StorageConfig } from '@prisma/client'

export function s3ConfigFixture(): S3StorageConfig {
  return {
    id: 'config', userId: 'owner', connectedAccountId: 'account', name: 'Test storage',
    bucket: 'bucket', region: 'us-east-1', endpoint: null, accessKeyIdEncrypted: 'fixture',
    secretAccessKeyEncrypted: 'fixture', forcePathStyle: false, etagMode: 'auto', etagProbeAt: null,
    prefix: '9drive', quotaBytes: null,
    status: 'active', createdAt: new Date(0), updatedAt: new Date(0),
  }
}
