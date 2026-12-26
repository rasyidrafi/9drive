import { execFileSync, spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { join, relative, sep } from 'node:path'
import { prepareLintCli } from './eslint.mjs'

const root = join(import.meta.dirname, '..')
const [mode, base] = process.argv.slice(2)
const staged = mode === '--staged'
if (!staged && (mode !== '--base' || !/^[a-f0-9]{40}$/.test(base ?? ''))) {
  throw new Error('Pass --staged or --base <full commit SHA>')
}

const git = (...args) => execFileSync('git', ['--literal-pathspecs', ...args], {
  cwd: root, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024,
})
// Match the old single-path patches: a rename destination is all new lines.
const diff = ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames', '--diff-filter=AM',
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
  // Never infer paths from quoted patch headers or assume ESLint's result order.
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
if (staged) {
  const stagedFiles = services.flatMap(({ files }) => files)
  if (git('diff', '--name-only', '--no-ext-diff', '--no-renames', '--', ...stagedFiles)) {
    throw new Error('Partially staged source detected. Stage or stash the remaining changes before linting.')
  }
  for (const { service, files } of services) {
    const cwd = join(root, service)
    const biome = join(cwd, 'node_modules/@biomejs/biome/bin/biome')
    const sources = files.filter(file => service === 'frontend' || file.endsWith('.ts'))
    if (sources.length) {
      const result = spawnSync(process.execPath, [biome, 'lint', ...sources], { cwd: root, stdio: 'inherit' })
      if (result.error) throw result.error
      if (result.status !== 0) process.exit(result.status ?? 1)
    }
  }
}

// This API invocation is a one-shot CLI, not an editor watch session.
process.env.TSESTREE_SINGLE_RUN = 'true'
prepareLintCli(join(root, services[0].service))
for (const { service, files } of services) {
  const cwd = join(root, service)
  const load = createRequire(join(cwd, 'package.json'))
  const { ESLint } = load('eslint')
  const eslint = new ESLint({ cwd, globInputPaths: false })
  const results = await eslint.lintFiles(files.map(file => join(root, file)))
  const findings = results.filter(result => result.messages.length).map(({ filePath, messages }) => ({
    path: relative(root, filePath).replaceAll(sep, '/'), messages,
  }))
  const changes = changedRanges(findings.map(({ path }) => path))
  for (const { path, messages } of findings) {
    const ranges = changes.get(path)
    if (!ranges) throw new Error(`Missing Git patch for ${path}`)
    for (const message of messages) {
      if (!message.fatal && message.line && !ranges.some(([start, end]) => start <= message.line && message.line < end)) continue
      console.error(`${path}:${message.line ?? 1}:${message.column ?? 1} ${message.ruleId ?? 'lint'} ${message.message}`)
      if (message.severity === 2) process.exitCode = 1
    }
  }
}
