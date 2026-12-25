#!/usr/bin/env node
'use strict'

// Creates or validates the shared media worker credential without ever
// printing it. The file lives on a private persistent volume shared by the
// backend and the built-in media worker.
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { randomBytes } = require('node:crypto')

const TOKEN_PATTERN = /^[0-9a-f]{64}$/
const GROUP_ID = Number.parseInt(process.env.MEDIA_WORKER_GID ?? '10001', 10)

function fail(message) {
  process.stderr.write(`${message}\n`)
  process.exit(1)
}

function isSafeFile(file) {
  const stat = fs.lstatSync(file)
  return stat.isFile() && !stat.isSymbolicLink()
}

function readToken(file) {
  let text
  try {
    if (!isSafeFile(file)) fail('Invalid media worker credential file.')
    text = fs.readFileSync(file, 'utf8')
  } catch {
    fail('Media worker credential is not readable.')
  }
  const token = text.trim()
  if (!TOKEN_PATTERN.test(token)) fail('Invalid media worker credential.')
  return token
}

function setPermissions(target, mode, owner) {
  try {
    if (owner) fs.chownSync(target, 0, GROUP_ID)
    fs.chmodSync(target, mode)
  } catch (error) {
    // Local/rootless smoke tests can run without permission to chown.
    if (error && (error.code === 'EPERM' || error.code === 'EACCES')) return
    throw error
  }
}

function ensureDirectory(dir) {
  const missing = []
  let current = dir
  for (;;) {
    try {
      const stat = fs.lstatSync(current)
      if (!stat.isDirectory() || stat.isSymbolicLink()) fail('Invalid media worker credential directory.')
      break
    } catch (error) {
      if (!error || error.code !== 'ENOENT') throw error
      missing.push(current)
      const parent = path.dirname(current)
      if (parent === current) break
      current = parent
    }
  }
  for (const entry of missing.reverse()) {
    fs.mkdirSync(entry, { mode: 0o755 })
    setPermissions(entry, 0o755, false)
  }
  // Never change the permissions of shared system directories if a caller
  // points MEDIA_WORKER_TOKEN_FILE directly at them; the dedicated volume
  // mount and any nested application directory are hardened instead.
  const systemDir = dir === path.parse(dir).root || dir === os.tmpdir()
  if (!systemDir) setPermissions(dir, 0o750, true)
}

function ensure(file) {
  if (!Number.isInteger(GROUP_ID) || GROUP_ID < 0) fail('Invalid media worker group id.')
  const dir = path.dirname(file)
  try {
    ensureDirectory(dir)
  } catch (error) {
    if (error && error.code) fail('Could not prepare the media worker credential directory.')
    throw error
  }

  let exists = false
  try {
    exists = isSafeFile(file)
  } catch (error) {
    if (!error || error.code !== 'ENOENT') throw error
  }
  if (exists) {
    readToken(file)
    setPermissions(file, 0o640, true)
    return
  }
  if (fs.existsSync(file)) fail('Invalid media worker credential file.')

  const temp = path.join(dir, `.media-worker-token-${process.pid}-${randomBytes(8).toString('hex')}`)
  const token = randomBytes(32).toString('hex')
  let fd
  try {
    fd = fs.openSync(temp, 'wx', 0o600)
    fs.writeFileSync(fd, `${token}\n`, 'utf8')
    fs.fsyncSync(fd)
    fs.closeSync(fd)
    fd = undefined
    try {
      // link() cannot overwrite an existing path: concurrent first starts
      // settle on one complete token instead of interleaving partial writes.
      fs.linkSync(temp, file)
    } catch (error) {
      if (!error || error.code !== 'EEXIST') throw error
      readToken(file)
      setPermissions(file, 0o640, true)
      return
    }
    try {
      const dirFd = fs.openSync(dir, 'r')
      try { fs.fsyncSync(dirFd) } finally { fs.closeSync(dirFd) }
    } catch { /* best effort directory flush */ }
    setPermissions(file, 0o640, true)
  } catch (error) {
    if (error && error.code === 'EEXIST') {
      readToken(file)
      setPermissions(file, 0o640, true)
      return
    }
    fail('Could not initialize the media worker credential.')
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd) } catch { /* ignore */ } }
    try { fs.unlinkSync(temp) } catch { /* ignore */ }
  }
}

function check(file) {
  try {
    if (!isSafeFile(file)) fail('Invalid media worker credential file.')
    readToken(file)
  } catch {
    fail('Invalid media worker credential.')
  }
}

const [command, file] = process.argv.slice(2)
if (!file || (command !== 'ensure' && command !== 'check')) {
  fail('Usage: media-token.cjs ensure|check FILE')
}
if (command === 'ensure') ensure(file)
else check(file)
