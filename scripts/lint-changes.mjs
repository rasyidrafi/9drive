import { execFileSync } from 'node:child_process'
import { realpathSync, statSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'

const root = realpathSync(join(import.meta.dirname, '..'))
const [mode, base] = process.argv.slice(2)
const staged = mode === '--staged'
if (!staged && (mode !== '--base' || !/^[a-f0-9]{40}$/.test(base ?? ''))) {
  throw new Error('Pass --staged or --base <full commit SHA>')
}

const git = (...args) => execFileSync('git', ['--literal-pathspecs', ...args], {
  cwd: root, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024,
})
// Match the old single-path patches: a rename destination is all new lines.
const diff = ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames', '--diff-filter=AMT',
  ...(staged ? ['--cached'] : [base, 'HEAD'])]
const paths = git(...diff, '--name-only', '-z', '--', 'backend/src', 'frontend/src').split('\0')

function addedLines(patch) {
  const ranges = []
  for (const match of patch.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)) {
    const start = Number(match[1])
    ranges.push([start, start + Number(match[2] ?? 1)])
  }
  return ranges
}

function changedRanges(files) {
  if (!files.length) return new Map()
  let output
  try {
    output = git(...diff, '--raw', '-z', '--patch', '--unified=0', '--', ...files)
  } catch (error) {
    if (files.length === 1 || !['ENOBUFS', 'E2BIG'].includes(error.code)) throw error
    const middle = Math.floor(files.length / 2)
    return new Map([...changedRanges(files.slice(0, middle)), ...changedRanges(files.slice(middle))])
  }
  // Git emits NUL-delimited metadata/path pairs, then patches in the same order.
  // Never infer paths from quoted patch headers or assume the linter's result order.
  const boundary = output.indexOf('\0\0')
  const records = output.slice(0, boundary).split('\0')
  const patches = output.slice(boundary + 2).split('\ndiff --git ')
  if (boundary < 0 || records.length !== 2 * files.length || patches.length !== files.length) {
    throw new Error('Unexpected Git patch set. Check for concurrent changes and retry.')
  }
  return new Map(patches.map((patch, index) => [records[index * 2 + 1], addedLines(patch)]))
}

const services = ['backend', 'frontend'].map(service => ({
  service,
  files: paths.filter(file => file.startsWith(`${service}/src/`) && /\.tsx?$/.test(file)),
})).filter(({ files }) => files.length)

if (!services.length) process.exit(0)
const selected = services.flatMap(({ files }) => files)
if (staged) {
  if (git('diff', '--name-only', '--no-ext-diff', '--no-renames', '--', ...selected)) {
    throw new Error('Partially staged source detected. Stage or stash the remaining changes before linting.')
  }
}
for (const path of selected) {
  const file = join(root, path)
  if (realpathSync(file) !== file || !statSync(file).isFile()) {
    throw new Error(`Expected a regular source file: ${path}`)
  }
}
if (staged) {
  for (const { service, files } of services) {
    const cwd = join(root, service)
    const biome = join(cwd, 'node_modules/@biomejs/biome/bin/biome')
    const sources = files.filter(file => service === 'frontend' || file.endsWith('.ts'))
    if (sources.length) {
      const result = Bun.spawnSync([process.execPath, biome, 'lint', '--', ...sources], {
        cwd: root, stdout: 'inherit', stderr: 'inherit',
      })
      if (!result.success) process.exit(result.exitCode || 1)
    }
  }
}

function runLint(cwd, args) {
  const lint = Bun.spawnSync([process.execPath, 'lint', '--no-script', '--no-inline-config', '-f', 'json', ...args], {
    cwd, stderr: 'inherit',
  })
  if (lint.signalCode || ![0, 1].includes(lint.exitCode)) {
    throw new Error(`Bun lint failed (exit ${lint.exitCode}).`)
  }
  return { results: JSON.parse(lint.stdout.toString()), exitCode: lint.exitCode }
}

function lintPath(cwd, filePath) {
  return relative(root, resolve(cwd, filePath)).replaceAll(sep, '/')
}

function hasError(message) {
  return message.fatal || message.severity === 2
}

function typedFindings({ cwd, files }) {
  const { results, exitCode } = runLint(cwd, [
    '--type-aware', '--tsconfig', 'tsconfig.ai.json', '-c', 'lint.config.mjs', '--',
    ...files.map(file => join(root, file)),
  ])
  if (!Array.isArray(results)) throw new Error('Unexpected typed Bun lint output.')
  const pending = new Set(files)
  const findings = results.map(({ filePath, messages }) => {
    const path = lintPath(cwd, filePath)
    if (!pending.delete(path) || !Array.isArray(messages)) {
      throw new Error(`Unexpected typed Bun lint result for ${path}.`)
    }
    return { path, messages }
  })
  if (pending.size) throw new Error(`Typed Bun lint skipped requested files: ${[...pending].join(', ')}`)
  if (exitCode && !findings.some(({ messages }) => messages.some(hasError))) {
    throw new Error('Typed Bun lint failed without reporting an error.')
  }
  return findings.filter(({ messages }) => messages.length)
}

function reactFindings({ cwd, files }) {
  const { results, exitCode } = runLint(cwd, [
    '-c', 'doctor.config.json', '--quiet', '--', ...files.map(file => join(root, file)),
  ])
  if (!Array.isArray(results?.diagnostics) || results.number_of_files !== files.length) {
    throw new Error('React lint did not check the requested file set.')
  }
  const requested = new Set(files)
  const findings = new Map()
  for (const { filename, labels, code, message, severity } of results.diagnostics) {
    if (severity !== 'error') continue
    const path = lintPath(cwd, filename)
    if (!requested.has(path)) throw new Error(`Unexpected React lint result for ${path}.`)
    const { line, column } = labels?.[0]?.span ?? {}
    if (!findings.has(path)) findings.set(path, [])
    findings.get(path).push({ line, column, ruleId: code, message, severity: 2 })
  }
  if (exitCode && !findings.size) throw new Error('React lint failed without reporting an error.')
  return Array.from(findings, ([path, messages]) => ({ path, messages }))
}

for (const { service, files } of services) {
  const options = { cwd: join(root, service), files }
  const findings = typedFindings(options)
  if (staged && service === 'frontend') findings.push(...reactFindings(options))
  const changes = changedRanges([...new Set(findings.map(({ path }) => path))])
  for (const { path, messages } of findings) {
    const ranges = changes.get(path)
    if (!ranges) throw new Error(`Missing Git patch for ${path}`)
    for (const message of messages) {
      if (!message.fatal && message.line && !ranges.some(([start, end]) => start <= message.line && message.line < end)) continue
      console.error(`${path}:${message.line ?? 1}:${message.column ?? 1} ${message.ruleId ?? 'lint'} ${message.message}`)
      if (hasError(message)) process.exitCode = 1
    }
  }
}
