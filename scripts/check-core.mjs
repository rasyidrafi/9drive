import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { sep } from 'node:path'
import ts from '../backend/node_modules/typescript/lib/typescript.js'

// Run from the repository root after the default builds. Check even unreachable
// source, not just the modules a particular smoke-test request happens to hit.
for (const service of ['backend', 'frontend']) {
  const root = `${service}/src`
  for (const entry of readdirSync(root, { recursive: true })) {
    const file = entry.split(sep).join('/')
    if (!/\.[cm]?[jt]sx?$/.test(file) || file.startsWith('modules/ai/')) continue
    const source = readFileSync(`${root}/${file}`, 'utf8')
    const imports = ts.preProcessFile(source, true, true).importedFiles
    for (const { fileName } of imports) {
      if (service === 'backend' && file === 'app.ts' && fileName === './modules/ai/index.js') continue
      assert.doesNotMatch(fileName, /(^|\/)(ai|bullmq|ioredis|redis|nine_drive_worker)(\/|$)/,
        `${root}/${file} imports ${fileName} across the core boundary`)
    }
  }
  for (const name of ['bullmq', 'ioredis', 'redis']) {
    assert.ok(!existsSync(`${service}/node_modules/${name}`), `${name} installed in ${service}`)
  }
}
assert.ok(!existsSync('backend/dist/modules/ai'), 'AI emitted by backend core build')
for (const file of readdirSync('frontend/dist', { recursive: true })) {
  if (file.endsWith('.js')) {
    const bundle = readFileSync(`frontend/dist/${file}`, 'utf8')
    assert.ok(!/\/system\/ai|\/worker\/v1|Any-model tasks enroll by task only|Machine learning/.test(bundle), `AI bundled in ${file}`)
  }
}
console.log('OK: core imports, dependencies and build outputs')
