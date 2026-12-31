import argon2 from 'argon2'
import { HttpError } from './http-error.js'
import { HTTP } from './http-status.js'

const MAX_ACTIVE_PASSWORD_OPERATIONS = 2
const MAX_WAITING_PASSWORD_OPERATIONS = 8
const PASSWORD_QUEUE_TIMEOUT_MS = 2_000
const waiting = new Set<() => void>()
let active = 0

function overloaded() {
  return new HttpError(HTTP.SERVICE_UNAVAILABLE, 'AUTH_PASSWORD_BUSY', 'Password checks are busy. Try again shortly.')
}

async function acquirePasswordSlot() {
  if (active < MAX_ACTIVE_PASSWORD_OPERATIONS) {
    active++
    return
  }
  if (waiting.size >= MAX_WAITING_PASSWORD_OPERATIONS) throw overloaded()
  await new Promise<void>((resolve, reject) => {
    const grant = () => { clearTimeout(timer); resolve() }
    const timer = setTimeout(() => { waiting.delete(grant); reject(overloaded()) }, PASSWORD_QUEUE_TIMEOUT_MS)
    waiting.add(grant)
  })
}

async function runPasswordOperation<T>(operation: () => Promise<T>) {
  await acquirePasswordSlot()
  try {
    return await operation()
  } finally {
    const next = waiting.values().next().value
    if (next) {
      waiting.delete(next)
      next()
    } else {
      active--
    }
  }
}

export function hashPassword(password: string) {
  return runPasswordOperation(() => argon2.hash(password))
}

export function verifyPassword(hash: string, password: string) {
  return runPasswordOperation(() => argon2.verify(hash, password))
}
