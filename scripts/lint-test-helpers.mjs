import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'

export function runLint(cwd, args, input) {
  const result = spawnSync(process.execPath, ['lint', '--no-script', '--threads=1', ...args], {
    cwd, input, encoding: 'utf8',
  })
  if (result.error) throw result.error
  const detail = result.stderr + result.stdout
  assert.ok(result.status === 0 || result.status === 1, detail)
  assert.ok(result.stdout.trim(), detail)
  return { data: JSON.parse(result.stdout), status: result.status, detail }
}

export function lintMessages(cwd, args, input) {
  const { data, status, detail } = runLint(cwd, ['--format=json', ...args], input)
  assert.equal(data.length, 1, detail)
  const messages = data.flatMap(file => file.messages)
  assert.ok(messages.every(message => !message.fatal && message.ruleId), detail)
  assert.equal(status, Number(messages.some(message => message.severity === 2)), detail)
  return messages
}
