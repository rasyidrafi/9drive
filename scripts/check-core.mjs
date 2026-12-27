import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { sep } from 'node:path'

const services = ['backend', 'frontend']
const [target, ...extra] = process.argv.slice(2)
assert.ok(!extra.length && (target === undefined || services.includes(target)),
  'Usage: bun scripts/check-core.mjs [backend|frontend]')
const selected = target ? [target] : services
const { default: ts } = await import(`../${target ?? 'backend'}/node_modules/typescript/lib/typescript.js`)

// Run from the repository root after the backend check and frontend build. Check even unreachable
// source, not just the modules a particular smoke-test request happens to hit.
for (const service of selected) {
  // Misplaced tests would silently miss the service shards.
  const ext = service === 'backend' ? 'ts' : 'mjs'
  const testFiles = new Bun.Glob('{src,tests}/**/*.{test,spec}.*')
  for (const entry of testFiles.scanSync({ cwd: service, dot: true })) {
    const file = entry.split(sep).join('/')
    if (file.split('/').includes('node_modules')) continue
    assert.ok(/^tests\/(ai\/)?[^/]+$/.test(file) && file.endsWith(`.test.${ext}`),
      `${service}/${file} is not collected by the core shards or test:ai`)
  }
  const root = `${service}/src`
  for (const entry of readdirSync(root, { recursive: true })) {
    const file = entry.split(sep).join('/')
    if (!/\.[cm]?[jt]sx?$/.test(file) || file.startsWith('modules/ai/')) continue
    const source = readFileSync(`${root}/${file}`, 'utf8')
    const imports = ts.preProcessFile(source, true, true).importedFiles
    for (const { fileName } of imports) {
      if (service === 'backend' && file === 'app.ts' && fileName === './modules/ai/index.ts') continue
      assert.doesNotMatch(fileName, /(^|\/)(ai|bullmq|ioredis|redis|nine_drive_worker)(\/|$)/,
        `${root}/${file} imports ${fileName} across the core boundary`)
    }
  }
  for (const name of ['bullmq', 'ioredis', 'redis']) {
    assert.ok(!existsSync(`${service}/node_modules/${name}`), `${name} installed in ${service}`)
  }
}
if (selected.includes('frontend')) {
  for (const file of readdirSync('frontend/dist', { recursive: true })) {
    if (file.endsWith('.js')) {
      const bundle = readFileSync(`frontend/dist/${file}`, 'utf8')
      assert.ok(!/\/system\/ai|\/worker\/v2\/ai|Any-model tasks enroll by task only|Machine learning/.test(bundle), `AI bundled in ${file}`)
    }
  }
}
console.log('OK: core imports, dependencies and frontend build output (when selected)')
