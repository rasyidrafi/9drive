// Disposable Compose database only. Never use this seeder outside the E2E stack.
import { randomBytes, createHash } from 'node:crypto'
import { chown, chmod, mkdir, writeFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import mysql from 'mysql2/promise'

const db = await mysql.createConnection({ host: 'mysql', user: 'root', password: 'disposable-test-only', database: 'isolated' })
const second = process.env.FIXTURE_OWNER === 'second'
const workers = [
  { name: 'Fixture thumbnails', id: process.env.FIXTURE_THUMBNAIL_ID, dir: '/tokens/thumbnail', grants: [{ task: 'image.thumbnail' }, { task: 'video.thumbnail' }] },
  { name: 'Fixture compression', id: process.env.FIXTURE_COMPRESSION_ID, dir: '/tokens/compression', grants: [], compression: ['image.compress', 'video.compress'] },
  { name: 'Fixture processing', id: process.env.FIXTURE_PROCESSING_ID, dir: '/tokens/processing', grants: [], processing: ['image.rendition', 'video.rendition', 'video.frame', 'ai.preview', 'people.thumbnail', 'people.grouping'] },
  { name: 'Fixture recovery', id: process.env.FIXTURE_RECOVERY_ID, dir: '/tokens/recovery', grants: [], processing: ['image.rendition', 'video.rendition'] },
].filter(w => !second || !w.compression)
if (workers.some(w => !/^[a-f0-9]{32}$/.test(w.id || ''))) throw new Error('Invalid disposable worker ID')
try {
  let owner
  const deadline = Date.now() + 600_000
  while (!owner && Date.now() < deadline) {
    const [rows] = await db.query(second
      ? "SELECT id FROM users WHERE status = 'active' AND email = 'vector-second@example.invalid' AND role = 'admin'"
      : "SELECT id FROM users WHERE status = 'active' AND role = 'admin' ORDER BY created_at ASC LIMIT 1")
    owner = rows[0]?.id
    if (!owner) await delay(500)
  }
  if (!owner) throw new Error('Fixture owner did not register')
  const secrets = workers.map(w => ({ ...w, token: randomBytes(32).toString('hex') }))
  await db.beginTransaction()
  try {
    for (const w of secrets) {
      const hash = createHash('sha256').update(w.token).digest('hex')
      await db.execute(`INSERT INTO workers (id, user_id, name, grants, status, credential_hash, compressionGrants, processingGrants, created_at, updated_at)
        VALUES (?, ?, ?, ?, 'active', ?, ?, ?, NOW(3), NOW(3))`,
        [w.id, owner, w.name, JSON.stringify(w.grants), hash,
          w.compression ? JSON.stringify(w.compression) : null, w.processing ? JSON.stringify(w.processing) : null])
    }
    await db.commit()
  } catch (error) { await db.rollback(); throw error }
  for (const w of secrets) {
    await mkdir(w.dir, { recursive: true, mode: 0o700 })
    await chown(w.dir, 10001, 10001)
    await chmod(w.dir, 0o700)
    const file = `${w.dir}/token`
    await writeFile(file, w.token, { mode: 0o600, flag: 'wx' })
    await chown(file, 10001, 10001)
  }
  await writeFile('/fixture-ready/ready', 'ready\n', { mode: 0o644, flag: 'wx' })
} finally { await db.end() }
