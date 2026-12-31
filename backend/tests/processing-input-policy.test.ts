import { expect, test } from 'bun:test'
import { failureDisposition } from '../src/modules/processing-worker/input-policy.js'
import { PROCESSING_ERROR_CODES, ProcessingWorkerError } from '../src/modules/processing-worker/protocol.js'

test('an aborted signal abandons the job silently', () => {
  expect(failureDisposition(new Error('boom'), true)).toBe('abandon')
})

test('a lost lease abandons the job silently', () => {
  const error = new ProcessingWorkerError(PROCESSING_ERROR_CODES.leaseLost)
  expect(failureDisposition(error, false)).toBe('abandon')
})

test('known and unknown failures are reported', () => {
  expect(failureDisposition(new ProcessingWorkerError(PROCESSING_ERROR_CODES.invalidJob), false)).toBe('report')
  expect(failureDisposition(new TypeError('boom'), false)).toBe('report')
})
