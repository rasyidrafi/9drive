#!/usr/bin/env node
// Executed on stdin in the actual backend image, with no host mounts.
// Seeds synthetic persisted thumbnails, then measures warm HTTP delivery.
import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { promises as fs } from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import sharp from 'sharp'
import { app } from './dist/app.js'
import { prisma } from './dist/config/prisma.js'
import { encryptText } from './dist/utils/crypto.js'
import { signAccessToken } from './dist/utils/jwt.js'
import { profileVersion } from './dist/modules/media/profile.js'

const OWNERS = Number(process.env.BENCH_OWNERS ?? 4)
const FILES_PER_OWNER = Number(process.env.BENCH_FILES_PER_OWNER ?? 16)
const WARM_ROUNDS = Number(process.env.BENCH_WARM_ROUNDS ?? 8)
const REVALIDATE_ROUNDS = Number(process.env.BENCH_REVALIDATE_ROUNDS ?? 8)
const CONCURRENT_ROUNDS = Number(process.env.BENCH_CONCURRENT_ROUNDS ?? 8)
const CONCURRENT_PER_OWNER = Number(process.env.BENCH_CONCURRENT_PER_OWNER ?? 4)
const label = process.env.BENCH_LABEL || 'unnamed'
const commit = process.env.BENCH_COMMIT || null

for (const [name, value] of Object.entries({ OWNERS, FILES_PER_OWNER, WARM_ROUNDS, REVALIDATE_ROUNDS, CONCURRENT_ROUNDS, CONCURRENT_PER_OWNER })) {
  if (!Number.isInteger(value) || value < 1) throw new Error(`Invalid benchmark size ${name}=${value}`)
}

let sourceVersion
try {
  ;({ sourceVersion } = await import('./dist/modules/media/version.js'))
} catch {
  // Phase 1 has no version.ts; queue.ts is the source of the identity there.
}
if (typeof sourceVersion !== 'function') ({ sourceVersion } = await import('./dist/modules/media/queue.js'))

const sha256 = value => createHash('sha256').update(value).digest('hex')

function percentile(sorted, p) {
  if (!sorted.length) return null
  const rank = Math.ceil((p / 100) * sorted.length)
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1]
}
function round(value) {
  return value == null ? null : Math.round(value * 1000) / 1000
}
function summarizeTimes(times) {
  if (!times.length) return { min: null, p50: null, p95: null, max: null, mean: null }
  const sorted = [...times].sort((a, b) => a - b)
  const sum = sorted.reduce((total, value) => total + value, 0)
  return {
    min: round(sorted[0]),
    p50: round(percentile(sorted, 50)),
    p95: round(percentile(sorted, 95)),
    max: round(sorted[sorted.length - 1]),
    mean: round(sum / sorted.length),
  }
}

function syntheticPixels(index, width, height) {
  const channels = 3
  const raw = Buffer.allocUnsafe(width * height * channels)
  let state = (0x12345678 ^ Math.imul(index + 1, 2654435761)) >>> 0
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0
      const noise = (state >>> 27) & 0x1f
      const p = (y * width + x) * channels
      const r = ((x * 255) / (width - 1)) | 0
      const g = ((y * 255) / (height - 1)) | 0
      const b = ((x + y) * 127 / (width + height - 2)) | 0
      raw[p] = (r + noise + index * 7) & 0xff
      raw[p + 1] = (g + (noise >> 1) + index * 3) & 0xff
      raw[p + 2] = (b + ((noise * 3) & 0x1f)) & 0xff
    }
  }
  return raw
}

async function syntheticWebp(index) {
  const width = 384
  const height = 288
  const data = await sharp(syntheticPixels(index, width, height), {
    raw: { width, height, channels: 3 },
  }).webp({ quality: 75 }).toBuffer()
  return data
}

async function databaseSelects() {
  try {
    const rows = await prisma.$queryRawUnsafe("SHOW GLOBAL STATUS LIKE 'Com_select'")
    const row = rows[0] || {}
    const value = row.Value ?? row.VALUE ?? Object.values(row).find(item => /^\d+$/.test(String(item)))
    return Number(value)
  } catch {
    return null
  }
}

function pickHeaders(response) {
  const h = response.headers
  return {
    'cache-control': h['cache-control'] ?? null,
    'content-type': h['content-type'] ?? null,
    'content-length': h['content-length'] ?? null,
    etag: h['etag'] ?? null,
    'last-modified': h['last-modified'] ?? null,
    vary: h['vary'] ?? null,
    'x-content-type-options': h['x-content-type-options'] ?? null,
  }
}

function createClient(baseUrl) {
  const target = new URL(baseUrl)
  const agent = new http.Agent({ keepAlive: true, maxSockets: Math.max(64, OWNERS * CONCURRENT_PER_OWNER + 8) })
  function request(requestPath, headers = {}) {
    return new Promise((resolve, reject) => {
      const started = process.hrtime.bigint()
      const req = http.request({
        hostname: target.hostname,
        port: target.port,
        method: 'GET',
        path: requestPath,
        headers: { Connection: 'keep-alive', ...headers },
        agent,
      }, response => {
        const chunks = []
        let bodyBytes = 0
        response.on('data', chunk => {
          chunks.push(chunk)
          bodyBytes += chunk.length
        })
        response.on('end', () => {
          const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6
          const body = Buffer.concat(chunks, bodyBytes)
          let headerText = `HTTP/1.1 ${response.statusCode} ${response.statusMessage}\r\n`
          for (let i = 0; i < response.rawHeaders.length; i += 2) {
            headerText += `${response.rawHeaders[i]}: ${response.rawHeaders[i + 1]}\r\n`
          }
          headerText += '\r\n'
          resolve({
            status: response.statusCode,
            headers: response.headers,
            body,
            bodyBytes,
            headerBytes: Buffer.byteLength(headerText),
            elapsedMs,
          })
        })
      })
      req.setTimeout(30_000, () => req.destroy(new Error('benchmark request timeout')))
      req.on('error', reject)
      req.end()
    })
  }
  return { request, close: () => agent.destroy() }
}

function newAccumulator() {
  return {
    requests: 0,
    times: [],
    statuses: {},
    bodyBytesByStatus: {},
    headerBytesByStatus: {},
    bodyBytes: 0,
    headerBytes: 0,
    mismatches: 0,
    badContentType: 0,
    badStatus: 0,
    bad304Body: 0,
    revalidateMismatches: 0,
    headerSamples: {},
    originReads: 0,
    dbSelects: null,
  }
}

function recordResponse(acc, response, expected, options = {}) {
  acc.requests++
  acc.times.push(response.elapsedMs)
  acc.statuses[response.status] = (acc.statuses[response.status] || 0) + 1
  acc.bodyBytesByStatus[response.status] = (acc.bodyBytesByStatus[response.status] || 0) + response.bodyBytes
  acc.headerBytesByStatus[response.status] = (acc.headerBytesByStatus[response.status] || 0) + response.headerBytes
  acc.bodyBytes += response.bodyBytes
  acc.headerBytes += response.headerBytes
  if (!acc.headerSamples[response.status]) {
    acc.headerSamples[response.status] = {
      headers: pickHeaders(response),
      headerBytes: response.headerBytes,
    }
  }
  if (options.expectedStatus !== undefined && response.status !== options.expectedStatus) {
    if (options.revalidate) acc.revalidateMismatches++
    else acc.badStatus++
  }
  if (options.revalidate && options.expectedStatus === undefined && options.acceptedStatuses && !options.acceptedStatuses.includes(response.status)) {
    acc.revalidateMismatches++
  }
  if (response.status === 200) {
    if (!String(response.headers['content-type'] || '').toLowerCase().startsWith('image/webp')) acc.badContentType++
    if (expected) {
      if (response.bodyBytes !== expected.size || sha256(response.body) !== expected.sha256) acc.mismatches++
    }
  } else if (response.status === 304) {
    if (response.bodyBytes !== 0) acc.bad304Body++
  } else if (response.status >= 400) {
    acc.badStatus++
  }
}

function finishAccumulator(acc, extra = {}) {
  const byStatus = {}
  const statuses = Object.keys(acc.statuses).sort((a, b) => Number(a) - Number(b))
  for (const status of statuses) {
    const body = acc.bodyBytesByStatus[status] || 0
    const headers = acc.headerBytesByStatus[status] || 0
    byStatus[status] = {
      requests: acc.statuses[status],
      bodyBytes: body,
      headerBytes: headers,
      totalBytes: body + headers,
      meanBodyBytes: round(body / acc.statuses[status]),
      meanHeaderBytes: round(headers / acc.statuses[status]),
      meanTotalBytes: round((body + headers) / acc.statuses[status]),
    }
  }
  return {
    requests: acc.requests,
    concurrency: extra.concurrency ?? 1,
    wallMs: round(extra.wallMs ?? null),
    latencyMs: summarizeTimes(acc.times),
    statuses: acc.statuses,
    bytes: {
      bodyBytes: acc.bodyBytes,
      headerBytes: acc.headerBytes,
      totalBytes: acc.bodyBytes + acc.headerBytes,
      byStatus,
    },
    originReads: acc.originReads,
    dbSelects: acc.dbSelects,
    errors: {
      dataMismatches: acc.mismatches,
      badContentType: acc.badContentType,
      badStatus: acc.badStatus,
      bad304Body: acc.bad304Body,
      revalidateMismatches: acc.revalidateMismatches,
    },
    headerSamples: acc.headerSamples,
  }
}

let originReads = 0
const origin = http.createServer((_req, res) => {
  originReads++
  res.statusCode = 500
  res.end('unexpected synthetic origin read')
})
origin.listen(0, '127.0.0.1')
await once(origin, 'listening')
const originPort = origin.address().port

const server = app.listen(0, '127.0.0.1')
await once(server, 'listening')
const serverAddress = server.address()
assert.ok(serverAddress && typeof serverAddress !== 'string')
const baseUrl = `http://127.0.0.1:${serverAddress.port}`
const client = createClient(baseUrl)

let exitCode = 0
let prismaDisconnected = false
try {
  assert.equal(await prisma.user.count(), 0, 'benchmark requires a freshly migrated empty database')
  const outputDir = path.resolve(process.env.MEDIA_OUTPUT_DIR || '/tmp/thumb-bench-outputs')
  await fs.mkdir(outputDir, { recursive: true, mode: 0o700 })
  await fs.chmod(outputDir, 0o700)

  const owners = []
  const files = []
  let totalOutputBytes = 0
  let minOutputBytes = Infinity
  let maxOutputBytes = 0
  let fixtureIndex = 0

  for (let ownerIndex = 0; ownerIndex < OWNERS; ownerIndex++) {
    const userId = randomUUID()
    const user = await prisma.user.create({
      data: {
        id: userId,
        name: `Bench owner ${ownerIndex}`,
        email: `thumb-bench-owner-${ownerIndex}@example.invalid`,
        passwordHash: 'benchmark-password-hash-unused',
        status: 'active',
        role: 'user',
      },
    })
    const session = await prisma.userSession.create({
      data: {
        userId: user.id,
        refreshTokenHash: `thumb-bench-session-${randomUUID()}`,
        expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
      },
    })
    const token = signAccessToken({ sub: user.id, sid: session.id })
    const account = await prisma.connectedAccount.create({
      data: {
        userId: user.id,
        provider: 's3',
        providerAccountId: `thumb-bench-account-${ownerIndex}`,
        email: user.email,
        scopes: [],
        status: 'connected',
      },
    })
    await prisma.s3StorageConfig.create({
      data: {
        userId: user.id,
        connectedAccountId: account.id,
        name: `Synthetic origin ${ownerIndex}`,
        bucket: 'thumb-benchmark',
        region: 'us-east-1',
        endpoint: `http://127.0.0.1:${originPort}`,
        accessKeyIdEncrypted: encryptText('benchmark-access-key'),
        secretAccessKeyEncrypted: encryptText('benchmark-secret-key'),
        forcePathStyle: true,
        prefix: '9drive',
        quotaBytes: null,
        status: 'active',
      },
    })
    const owner = { index: ownerIndex, userId: user.id, accountId: account.id, token, files: [] }
    owners.push(owner)

    for (let fileIndex = 0; fileIndex < FILES_PER_OWNER; fileIndex++) {
      const id = randomUUID()
      const jobId = randomUUID()
      const data = await syntheticWebp(fixtureIndex)
      const digest = sha256(data)
      const outputKey = `v1-${jobId}-${randomBytes(8).toString('hex')}-${digest}.webp`
      await fs.writeFile(path.join(outputDir, outputKey), data, { mode: 0o600 })
      const file = await prisma.file.create({
        data: {
          id,
          userId: owner.userId,
          connectedAccountId: owner.accountId,
          provider: 's3',
          providerFileId: `synthetic-origin/${ownerIndex}/${fileIndex}.jpg`,
          name: `synthetic-${ownerIndex}-${fileIndex}.jpg`,
          mimeType: 'image/jpeg',
          sizeBytes: BigInt(200_000 + fixtureIndex * 1009),
          checksum: `synthetic-checksum-${ownerIndex}-${fileIndex}`,
          status: 'active',
          starred: false,
          mediaIndexedAt: new Date(),
        },
      })
      await prisma.mediaJob.create({
        data: {
          id: jobId,
          fileId: file.id,
          userId: owner.userId,
          task: 'image.thumbnail',
          sourceVersion: sourceVersion(file),
          profileVersion,
          priority: 100,
          status: 'completed',
          attempt: 0,
          availableAt: new Date(),
          workerId: 'builtin',
          outputKey,
          outputBytes: data.length,
        },
      })
      const entry = {
        id: file.id,
        ownerIndex,
        ownerId: owner.userId,
        token,
        expected: { sha256: digest, size: data.length },
        unversionedPath: `/files/${encodeURIComponent(file.id)}/thumbnail`,
        version: null,
        path: null,
        etag: null,
        lastModified: null,
      }
      owner.files.push(entry)
      files.push(entry)
      totalOutputBytes += data.length
      minOutputBytes = Math.min(minOutputBytes, data.length)
      maxOutputBytes = Math.max(maxOutputBytes, data.length)
      fixtureIndex++
    }
  }

  const jobsBefore = {
    total: await prisma.mediaJob.count(),
    completed: await prisma.mediaJob.count({ where: { status: 'completed' } }),
    withOutput: await prisma.mediaJob.count({ where: { status: 'completed', outputKey: { not: null } } }),
  }

  // Prepass: authorize, discover DTO thumbnailVersion, verify one durable hit,
  // and collect response validators. Not included in timed samples.
  let versionedCount = 0
  let validatorsFound = 0
  let revalidationEligible = 0
  for (const file of files) {
    const auth = { Authorization: `Bearer ${file.token}`, Accept: 'application/json' }
    const dtoResponse = await client.request(`/files/${encodeURIComponent(file.id)}`, auth)
    assert.equal(dtoResponse.status, 200, `file DTO status ${dtoResponse.status}`)
    const dto = JSON.parse(dtoResponse.body.toString('utf8'))
    const version = dto?.file?.thumbnailVersion
    if (typeof version === 'string' && version.length > 0) {
      file.version = version
      versionedCount++
    }
    file.path = file.version ? `${file.unversionedPath}?v=${encodeURIComponent(file.version)}` : file.unversionedPath
    const warm = await client.request(file.path, { Authorization: `Bearer ${file.token}`, Accept: 'image/webp' })
    assert.equal(warm.status, 200, `warm prepass status ${warm.status}`)
    assert.equal(sha256(warm.body), file.expected.sha256, 'warm prepass bytes mismatch')
    assert.ok(String(warm.headers['content-type'] || '').toLowerCase().startsWith('image/webp'), 'warm prepass content type')
    file.cacheControl = warm.headers['cache-control'] ?? ''
    file.etag = warm.headers['etag'] ?? null
    file.lastModified = warm.headers['last-modified'] ?? null
    // A no-store response is not reusable by a compliant client cache, even if
    // Express auto-generated a weak ETag on it. Only non-no-store responses
    // participate in the conditional revalidation scenario.
    file.revalidationEligible = Boolean((file.etag || file.lastModified) && !/\bno-store\b/i.test(file.cacheControl))
    if (file.etag || file.lastModified) validatorsFound++
    if (file.revalidationEligible) revalidationEligible++
  }
  const versionedSupported = versionedCount === files.length && files.length > 0

  const warmAcc = newAccumulator()
  let readsBefore = originReads
  let selectsBefore = await databaseSelects()
  let started = process.hrtime.bigint()
  for (let roundIndex = 0; roundIndex < WARM_ROUNDS; roundIndex++) {
    for (let i = 0; i < files.length; i++) {
      const file = files[(i + roundIndex * 3) % files.length]
      const response = await client.request(file.path, { Authorization: `Bearer ${file.token}`, Accept: 'image/webp' })
      recordResponse(warmAcc, response, file.expected, { expectedStatus: 200 })
    }
  }
  const warmWallMs = Number(process.hrtime.bigint() - started) / 1e6
  warmAcc.originReads = originReads - readsBefore
  const selectsAfterWarm = await databaseSelects()
  warmAcc.dbSelects = selectsBefore == null || selectsAfterWarm == null ? null : selectsAfterWarm - selectsBefore

  const revalidateAcc = newAccumulator()
  readsBefore = originReads
  selectsBefore = await databaseSelects()
  started = process.hrtime.bigint()
  for (let roundIndex = 0; roundIndex < REVALIDATE_ROUNDS; roundIndex++) {
    for (let i = 0; i < files.length; i++) {
      const file = files[(i + roundIndex * 3) % files.length]
      const headers = { Authorization: `Bearer ${file.token}`, Accept: 'image/webp' }
      if (file.revalidationEligible && file.etag) headers['If-None-Match'] = file.etag
      else if (file.revalidationEligible && file.lastModified) headers['If-Modified-Since'] = file.lastModified
      const response = await client.request(file.path, headers)
      recordResponse(revalidateAcc, response, file.expected, {
        revalidate: true,
        expectedStatus: file.revalidationEligible ? 304 : 200,
      })
    }
  }
  const revalidateWallMs = Number(process.hrtime.bigint() - started) / 1e6
  revalidateAcc.originReads = originReads - readsBefore
  const selectsAfterRevalidate = await databaseSelects()
  revalidateAcc.dbSelects = selectsBefore == null || selectsAfterRevalidate == null ? null : selectsAfterRevalidate - selectsBefore

  const concurrentAcc = newAccumulator()
  readsBefore = originReads
  selectsBefore = await databaseSelects()
  started = process.hrtime.bigint()
  const ownerWorkers = owners.map(async owner => {
    const work = []
    for (let roundIndex = 0; roundIndex < CONCURRENT_ROUNDS; roundIndex++) {
      for (const file of owner.files) work.push(file)
    }
    const workerTasks = []
    for (let workerIndex = 0; workerIndex < CONCURRENT_PER_OWNER; workerIndex++) {
      workerTasks.push((async () => {
        for (let i = workerIndex; i < work.length; i += CONCURRENT_PER_OWNER) {
          const file = work[i]
          const response = await client.request(file.path, { Authorization: `Bearer ${file.token}`, Accept: 'image/webp' })
          recordResponse(concurrentAcc, response, file.expected, { expectedStatus: 200 })
        }
      })())
    }
    await Promise.all(workerTasks)
  })
  await Promise.all(ownerWorkers)
  const concurrentWallMs = Number(process.hrtime.bigint() - started) / 1e6
  concurrentAcc.originReads = originReads - readsBefore
  const selectsAfterConcurrent = await databaseSelects()
  concurrentAcc.dbSelects = selectsBefore == null || selectsAfterConcurrent == null ? null : selectsAfterConcurrent - selectsBefore

  // Access-control, stale-version and unversioned behavior probes.
  const sampleOwner = owners[0]
  const otherOwner = owners[1] || owners[0]
  const sampleFile = sampleOwner.files[0]
  const missingAuth = await client.request(sampleFile.unversionedPath)
  const crossOwner = await client.request(sampleFile.unversionedPath, { Authorization: `Bearer ${otherOwner.token}` })
  const crossOwnerVersioned = versionedSupported
    ? await client.request(sampleFile.path, { Authorization: `Bearer ${otherOwner.token}` })
    : null
  const staleVersion = versionedSupported
    ? await client.request(`${sampleFile.unversionedPath}?v=stale-thumbnail-version`, { Authorization: `Bearer ${sampleOwner.token}` })
    : null
  const unversionedProbe = await client.request(sampleFile.unversionedPath, {
    Authorization: `Bearer ${sampleOwner.token}`, Accept: 'image/webp',
  })
  let unversionedConditional = null
  if (unversionedProbe.headers['etag']) {
    unversionedConditional = await client.request(sampleFile.unversionedPath, {
      Authorization: `Bearer ${sampleOwner.token}`,
      Accept: 'image/webp',
      'If-None-Match': unversionedProbe.headers['etag'],
    })
  } else if (unversionedProbe.headers['last-modified']) {
    unversionedConditional = await client.request(sampleFile.unversionedPath, {
      Authorization: `Bearer ${sampleOwner.token}`,
      Accept: 'image/webp',
      'If-Modified-Since': unversionedProbe.headers['last-modified'],
    })
  }

  const jobsAfter = {
    total: await prisma.mediaJob.count(),
    completed: await prisma.mediaJob.count({ where: { status: 'completed' } }),
    withOutput: await prisma.mediaJob.count({ where: { status: 'completed', outputKey: { not: null } } }),
  }
  const jobsUnchanged = JSON.stringify(jobsBefore) === JSON.stringify(jobsAfter)

  const warm = finishAccumulator(warmAcc, { concurrency: 1, wallMs: warmWallMs })
  const revalidate = finishAccumulator(revalidateAcc, { concurrency: 1, wallMs: revalidateWallMs })
  const concurrentOwners = finishAccumulator(concurrentAcc, {
    concurrency: OWNERS * CONCURRENT_PER_OWNER,
    wallMs: concurrentWallMs,
  })

  const failures = []
  if (warm.errors.dataMismatches) failures.push('warm data mismatch')
  if (warm.errors.badContentType) failures.push('warm bad content type')
  if (warm.errors.badStatus) failures.push('warm bad status')
  if (revalidate.errors.dataMismatches) failures.push('revalidate data mismatch')
  if (revalidate.errors.badContentType) failures.push('revalidate bad content type')
  if (revalidate.errors.badStatus) failures.push('revalidate bad status')
  if (revalidate.errors.bad304Body) failures.push('revalidate 304 body was not empty')
  if (revalidate.errors.revalidateMismatches) failures.push('revalidate status did not match validator contract')
  if (concurrentOwners.errors.dataMismatches) failures.push('concurrent owners data mismatch')
  if (concurrentOwners.errors.badContentType) failures.push('concurrent owners bad content type')
  if (concurrentOwners.errors.badStatus) failures.push('concurrent owners bad status')
  if (warm.originReads !== 0 || revalidate.originReads !== 0 || concurrentOwners.originReads !== 0) {
    failures.push('unexpected origin read')
  }
  if (!jobsUnchanged) failures.push('media job rows mutated')
  if (missingAuth.status !== 401) failures.push(`unauthenticated status ${missingAuth.status}`)
  if (crossOwner.status !== 404) failures.push(`cross-owner status ${crossOwner.status}`)
  if (crossOwnerVersioned && crossOwnerVersioned.status !== 404) failures.push(`cross-owner versioned status ${crossOwnerVersioned.status}`)
  if (staleVersion && (staleVersion.status < 400 || staleVersion.status >= 500)) failures.push(`stale version status ${staleVersion.status}`)
  if (unversionedProbe.status !== 200) failures.push(`unversioned probe status ${unversionedProbe.status}`)
  if (sha256(unversionedProbe.body) !== sampleFile.expected.sha256) failures.push('unversioned probe bytes mismatch')
  if (!String(unversionedProbe.headers['cache-control'] || '').includes('no-store')) failures.push('unversioned response not no-store')

  const result = {
    label,
    commit,
    generatedAt: new Date().toISOString(),
    environment: {
      node: process.version,
      platform: `${process.platform}/${process.arch}`,
      cpuCount: os.cpus().length,
      cpuModel: os.cpus()[0]?.model ?? null,
    },
    fixture: {
      owners: OWNERS,
      filesPerOwner: FILES_PER_OWNER,
      totalFiles: files.length,
      format: 'synthetic 384x288 patterned WebP, quality 75',
      profileVersion,
      outputBytes: {
        total: totalOutputBytes,
        min: minOutputBytes,
        max: maxOutputBytes,
        mean: round(totalOutputBytes / files.length),
      },
    },
    contract: {
      versionedSupported,
      versionedFiles: versionedCount,
      responseValidators: validatorsFound,
      revalidationEligibleFiles: revalidationEligible,
      staleVersionStatus: staleVersion?.status ?? null,
      unauthenticatedStatus: missingAuth.status,
      crossOwnerStatus: crossOwner.status,
      crossOwnerVersionedStatus: crossOwnerVersioned?.status ?? null,
      unversionedProbeHeaders: pickHeaders(unversionedProbe),
      unversionedConditionalStatus: unversionedConditional?.status ?? null,
      unversionedConditionalBodyBytes: unversionedConditional?.bodyBytes ?? null,
      mediaJobsUnchanged: jobsUnchanged,
      syntheticOriginReads: originReads,
    },
    scenarios: {
      warm: { path: versionedSupported ? 'versioned' : 'unversioned', ...warm },
      revalidate: { path: versionedSupported ? 'versioned' : 'unversioned', ...revalidate },
      concurrentOwners: { path: versionedSupported ? 'versioned' : 'unversioned', ...concurrentOwners },
    },
    failures,
  }

  console.log(JSON.stringify(result, null, 2))
  if (failures.length) exitCode = 1
} catch (error) {
  console.error(error instanceof Error ? error.stack || error.message : String(error))
  exitCode = 1
} finally {
  closeApp: {
    client.close()
    await new Promise(resolve => server.close(resolve))
    await new Promise(resolve => origin.close(resolve))
  }
  if (!prismaDisconnected) {
    prismaDisconnected = true
    await prisma.$disconnect().catch(() => {})
  }
}
process.exitCode = exitCode
