import { Buffer } from 'node:buffer'
import { createWriteStream } from 'node:fs'
import { mkdtemp, open, rename, rm, stat } from 'node:fs/promises'
import path from 'node:path'
import { finished, pipeline } from 'node:stream/promises'
import Busboy from 'busboy'
import type { Request, Response } from 'express'
import { Router } from 'express'
import { env } from '../../config/env.js'
import { prisma } from '../../config/prisma.js'
import { HTTP } from '../../utils/http-status.js'
import { isMissingFile } from './files.js'

export const databaseRouter = Router()

async function databaseFilePath() {
  // WHY: Network database URLs are not filesystem paths and cannot use these endpoints.
  if (!/^(sqlite|file):/.test(env.DATABASE_URL)) return null
  const [filename] = env.DATABASE_URL.replace(/^(sqlite|file):/, '').split('?')
  if (!filename || filename === ':memory:') return null
  if (path.isAbsolute(filename)) return filename

  const candidates = ['prisma', 'backend/prisma', '../backend/prisma']
  for (const dir of candidates) {
    try {
      if ((await stat(dir)).isDirectory()) return path.resolve(dir, filename)
    } catch (error) {
      if (!isMissingFile(error)) throw error
    }
  }
  return path.resolve('../backend/prisma', filename)
}

databaseRouter.get('/backup', async (_req, res) => {
  try {
    const dbPath = await databaseFilePath()
    if (dbPath !== null && (await stat(dbPath)).isFile()) {
      const file = await open(dbPath, 'r')
      res.setHeader('Content-Disposition', 'attachment; filename=9drive-backup.db')
      res.setHeader('Content-Type', 'application/octet-stream')
      await pipeline(file.createReadStream(), res)
      return
    }
  } catch (error) {
    if (res.destroyed) return
    if (!isMissingFile(error)) throw error
  }
  return res.status(HTTP.NOT_FOUND).json({ code: 'NOT_FOUND', message: 'Database file not found.' })
})

const SQLITE_HEADER_BYTES = 100
const SQLITE_SIGNATURE = 'SQLite format 3\0'
const RESTART_DELAY_MS = 2000

async function hasSqliteHeader(filename: string) {
  const file = await open(filename, 'r')
  try {
    const header = Buffer.alloc(SQLITE_HEADER_BYTES)
    const { bytesRead } = await file.read(header, 0, header.length, 0)
    return bytesRead === header.length && header.toString('latin1', 0, SQLITE_SIGNATURE.length) === SQLITE_SIGNATURE
  } finally {
    await file.close()
  }
}

let restoreInProgress = false

type RestoreExchange = { req: Request; res: Response }
type RestoreUpload = ReturnType<typeof Busboy>

function createRestoreParser({ req, res }: RestoreExchange): RestoreUpload | undefined {
  try {
    return Busboy({ headers: req.headers, limits: { files: 1 } })
  } catch {
    res.status(HTTP.BAD_REQUEST).json({ code: 'BAD_REQUEST', message: 'Invalid multipart upload.' })
  }
}

function openRestoreUpload({ req, res }: RestoreExchange, parser: RestoreUpload) {
  const controller = new AbortController()
  const abort = () => controller.abort()
  res.once('close', abort)
  let write: Promise<void> | undefined
  let writeFailed = false

  async function receive(tempDbPath: string) {
    parser.on('file', (_name, file) => {
      write = pipeline(file, createWriteStream(tempDbPath, { flags: 'wx', mode: 0o600 }), { signal: controller.signal }).catch(() => {
        writeFailed = true
        parser.destroy()
      })
    })

    try {
      controller.signal.throwIfAborted()
      const parsed = finished(parser, { signal: controller.signal, cleanup: true })
      req.pipe(parser)
      await parsed
      if (!write) {
        res.status(HTTP.BAD_REQUEST).json({ code: 'BAD_REQUEST', message: 'No file uploaded.' })
        return false
      }
      await write
    } catch {
      if (res.destroyed) return false
      if (!writeFailed) {
        res.status(HTTP.BAD_REQUEST).json({ code: 'BAD_REQUEST', message: 'Invalid multipart upload.' })
        return false
      }
    }

    if (writeFailed) {
      res.status(HTTP.INTERNAL_SERVER_ERROR).json({ code: 'WRITE_ERROR', message: 'Failed to write temporary database file.' })
      return false
    }
    return true
  }

  async function close() {
    res.off('close', abort)
    req.unpipe(parser)
    abort()
    parser.destroy()
    // WHY: The staging directory cannot be removed while the writer is still open.
    await write
  }

  return { receive, close, signal: controller.signal }
}

type RestorePaths = { dbPath: string; tempDbPath: string }

async function replaceDatabaseFile({ dbPath, tempDbPath }: RestorePaths, signal: AbortSignal) {
  // WHY: Disconnect before replacing the database, and do not replace it if the client disconnected while waiting.
  signal.throwIfAborted()
  await prisma.$disconnect()
  signal.throwIfAborted()
  await rename(tempDbPath, dbPath)
}

async function cleanRestoreDirectory(tempDir: string | undefined) {
  try {
    if (tempDir !== undefined) await rm(tempDir, { recursive: true, force: true })
  } catch {
    // WHY: Cleanup failure must not hide the restore result or block another attempt.
  }
}

async function installRestoreUpload(
  paths: RestorePaths,
  { upload, res }: { upload: ReturnType<typeof openRestoreUpload>; res: Response },
) {
  if (!await upload.receive(paths.tempDbPath)) return false
  if (!await hasSqliteHeader(paths.tempDbPath)) {
    res.status(HTTP.BAD_REQUEST).json({ code: 'BAD_REQUEST', message: 'Uploaded file is not a SQLite database.' })
    return false
  }
  await replaceDatabaseFile(paths, upload.signal)
  return true
}

async function restoreDatabase(exchange: RestoreExchange, parser: RestoreUpload) {
  const { res } = exchange
  restoreInProgress = true
  const upload = openRestoreUpload(exchange, parser)
  let tempDir: string | undefined
  let restored = false
  try {
    const dbPath = await databaseFilePath()
    if (dbPath === null) {
      return res.status(HTTP.BAD_REQUEST).json({ code: 'BAD_REQUEST', message: 'File-based database restore is unavailable.' })
    }
    // WHY: Stage alongside the destination so rename can atomically replace the database.
    tempDir = await mkdtemp(path.join(path.dirname(dbPath), '.restore-'))
    const tempDbPath = path.join(tempDir, 'database.db')

    restored = await installRestoreUpload({ dbPath, tempDbPath }, { upload, res })
    if (!restored) return
    setTimeout(() => process.exit(0), RESTART_DELAY_MS)
    return res.json({
      status: 'success',
      message: 'Database restored successfully. Server will restart in 2 seconds.',
    })
  } catch {
    if (!res.destroyed && !res.headersSent) {
      return res.status(HTTP.INTERNAL_SERVER_ERROR).json({ code: 'RESTORE_FAILED', message: 'Failed to restore database.' })
    }
  } finally {
    await upload.close()
    await cleanRestoreDirectory(tempDir)
    // WHY: Keep the lock after replacement until the scheduled restart.
    if (!restored) restoreInProgress = false
  }
}

databaseRouter.post('/restore', async (req, res) => {
  if (!req.headers['content-type']?.includes('multipart/form-data')) {
    return res.status(HTTP.BAD_REQUEST).json({ code: 'BAD_REQUEST', message: 'multipart/form-data required.' })
  }
  if (restoreInProgress) {
    return res.status(HTTP.CONFLICT).json({ code: 'RESTORE_IN_PROGRESS', message: 'A database restore is already in progress.' })
  }

  const exchange = { req, res }
  const parser = createRestoreParser(exchange)
  if (parser) return await restoreDatabase(exchange, parser)
})
