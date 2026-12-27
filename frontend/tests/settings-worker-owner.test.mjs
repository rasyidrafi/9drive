import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'bun:test'
import { resolveSettingsSection } from '../src/modules/settings/navigation.ts'

const source = (path) => readFileSync(new URL(`../src/${path}`, import.meta.url), 'utf8')

test('members can open workers but not administration', () => {
  const member = { isAdmin: false, adminReady: true }
  assert.equal(resolveSettingsSection('workers', member), 'workers')
  assert.equal(resolveSettingsSection('workers-ai', member), 'workers')
  assert.equal(resolveSettingsSection('jobs-ai', member), 'storage')
  assert.equal(resolveSettingsSection('database', member), 'storage')
  const page = source('pages/SettingsPage.tsx')
  assert.match(page, /<PersonalWorkers\s*\/>/)
  assert.match(page, /profile\.isAdmin && <SettingsAdministration/)
})

test('member worker tabs expose only owner-scoped panels and require trust', () => {
  const panel = source('modules/settings/personal-workers.tsx')
  assert.match(panel, /ProcessingWorkerScope\.Provider value="me"/)
  assert.match(panel, /<MediaWorkers personal\s*\/>/)
  assert.match(panel, /<CompressionWorkersAdmin personal\s*\/>/)
  assert.doesNotMatch(panel, /id: 'ai'/)
  const media = source('modules/settings/media-settings.tsx')
  for (const path of ['/me/media/overview', '/me/media/policy', '/me/media/workers']) assert.ok(media.includes(path))
  assert.match(media, /!personal && <p><Link/)
  assert.match(source('modules/settings/media-settings-worker-dialogs.tsx'), /if \(!trusted\)/)
  const compression = source('modules/settings/compression-workers-registration-state.ts')
  assert.match(compression, /if \(!trusted\)/)
  assert.match(compression, /JSON\.stringify\(\{ \.\.\.config, trusted: true \}\)/)
})

test('dashboard requests follow the authenticated scope and family resources are shown', () => {
  const state = source('modules/settings/processing-workers-state.ts')
  assert.match(state, /useProcessingWorkerBase\(\)/)
  assert.match(state, /\$\{base\}\/processing\/routing/)
  assert.match(state, /\$\{base\}\/processing\/\$\{encodeURIComponent\(worker\.id\)\}\/revoke/)
  const fleet = source('modules/settings/worker-fleet.tsx')
  assert.match(fleet, /processingFactEntries\(readPlainRecord\(state\.resources\)\)/)
  assert.match(fleet, /Heartbeat/)
})
