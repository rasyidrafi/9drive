import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import {
  adminFilterLabels,
  adminFilters,
  adminFiltersFor,
  compressionHash,
  compressionTabForHash,
  compressionTabs,
  filteredHash,
  isAdminHash,
  parseSettingsHash,
  processingHash,
  processingTabHref,
  processingTabLabels,
  processingTabs,
  processingTabsFor,
  rememberProcessingHash,
  resolveSettingsSection,
  settingsSectionHash,
  thumbnailsHash,
  thumbnailsTabForHash,
  thumbnailsTabs,
} from '../src/modules/settings/navigation.ts'

const here = new URL('.', import.meta.url)
const read = (name) => readFileSync(fileURLToPath(new URL(name, here)), 'utf8')

test('canonical sections, processing tabs and admin filters', () => {
  assert.deepEqual([...adminFilters], ['all', 'thumbnails', 'compression', 'ai'])
  assert.deepEqual(Object.keys(adminFilterLabels), [...adminFilters])
  assert.deepEqual([...processingTabs], ['thumbnails', 'compression', 'ai', 'index'])
  assert.equal(processingTabLabels.ai, 'AI features')
  assert.equal(processingTabLabels.index, 'Index & people')
  assert.deepEqual([...thumbnailsTabs], ['settings', 'history'])
  assert.equal(thumbnailsHash('settings'), '#processing')
  assert.equal(thumbnailsHash('history'), '#processing-history')
  assert.equal(thumbnailsTabForHash('#processing-history'), 'history')
  assert.equal(thumbnailsTabForHash('#processing'), 'settings')
  assert.equal(thumbnailsTabForHash('#processing-thumbnails'), 'settings')
  assert.deepEqual(parseSettingsHash('processing'), { section: 'processing', tab: 'thumbnails', filter: 'all' })
  assert.deepEqual(parseSettingsHash('processing-history'), { section: 'processing', tab: 'thumbnails', filter: 'all' })
  assert.deepEqual(parseSettingsHash('processing-ai'), { section: 'processing', tab: 'ai', filter: 'all' })
  assert.deepEqual(parseSettingsHash('processing/index'), { section: 'processing', tab: 'index', filter: 'all' })
  assert.deepEqual(parseSettingsHash('workers'), { section: 'workers', tab: 'thumbnails', filter: 'all' })
  assert.deepEqual(parseSettingsHash('workers-compression'), { section: 'workers', tab: 'thumbnails', filter: 'compression' })
  assert.deepEqual(parseSettingsHash('jobs/ai'), { section: 'jobs', tab: 'thumbnails', filter: 'ai' })
  assert.deepEqual(parseSettingsHash('#jobs-thumbnails'), { section: 'jobs', tab: 'thumbnails', filter: 'thumbnails' })
  assert.equal(parseSettingsHash(''), null)
  assert.equal(parseSettingsHash('nope'), null)
  assert.equal(processingHash('thumbnails'), '#processing')
  assert.equal(processingHash('ai'), '#processing-ai')
  assert.equal(filteredHash('workers', 'all'), '#workers')
  assert.equal(filteredHash('jobs', 'compression'), '#jobs-compression')
  assert.equal(settingsSectionHash('jobs'), '#jobs')
})

test('processing tabs remember their subtab so switching back does not reset to Settings', () => {
  assert.equal(processingTabHref('thumbnails'), '#processing')
  assert.equal(processingTabHref('compression'), '#compression')
  assert.equal(processingTabHref('ai'), '#processing-ai')
  assert.equal(processingTabHref('index'), '#processing-index')
  rememberProcessingHash('#processing-history')
  rememberProcessingHash('#compression-review')
  rememberProcessingHash('#processing-ai-profiles')
  rememberProcessingHash('#processing-index')
  assert.equal(processingTabHref('thumbnails'), '#processing-history')
  assert.equal(processingTabHref('compression'), '#compression-review')
  assert.equal(processingTabHref('ai'), '#processing-ai-profiles')
  assert.equal(processingTabHref('index'), '#processing-index')
  rememberProcessingHash('#processing')
  rememberProcessingHash('#compression-history')
  assert.equal(processingTabHref('thumbnails'), '#processing')
  assert.equal(processingTabHref('compression'), '#compression-history')
  assert.equal(processingTabHref('ai'), '#processing-ai-profiles')
  rememberProcessingHash('#workers-thumbnails')
  rememberProcessingHash('nope')
  rememberProcessingHash('')
  assert.equal(processingTabHref('thumbnails'), '#processing')
  assert.equal(processingTabHref('compression'), '#compression-history')
})

test('legacy hashes keep resolving without rewriting the URL', () => {
  const cases = {
    'media-processing': ['processing', 'thumbnails', 'all'],
    'media-workers': ['workers', 'thumbnails', 'thumbnails'],
    'media-jobs': ['jobs', 'thumbnails', 'thumbnails'],
    'machine-learning': ['processing', 'ai', 'all'],
    'ml-title': ['processing', 'ai', 'all'],
    'ml-queue': ['processing', 'ai', 'all'],
    'ml-index': ['processing', 'index', 'all'],
    'ml-vector-title': ['processing', 'index', 'all'],
    'ml-people-title': ['processing', 'index', 'all'],
    'ml-workers': ['workers', 'thumbnails', 'ai'],
    'ml-jobs': ['jobs', 'thumbnails', 'ai'],
    'compression-workers': ['workers', 'thumbnails', 'compression'],
    'compression-jobs': ['jobs', 'thumbnails', 'compression'],
  }
  for (const [hash, [section, tab, filter]] of Object.entries(cases)) {
    assert.deepEqual(parseSettingsHash(hash), { section, tab, filter }, hash)
    assert.equal(isAdminHash(hash), true, hash)
  }
})

test('AI capabilities gate tabs and filters; non-admins never land on admin sections', () => {
  assert.deepEqual([...processingTabsFor(true)], ['thumbnails', 'compression', 'ai', 'index'])
  assert.deepEqual([...processingTabsFor(false)], ['thumbnails', 'compression'])
  assert.deepEqual([...adminFiltersFor(true)], ['thumbnails', 'compression', 'ai'])
  assert.deepEqual([...adminFiltersFor(false)], ['thumbnails', 'compression'])
  assert.equal(resolveSettingsSection('jobs-ai', { isAdmin: true, adminReady: true }), 'jobs')
  assert.equal(resolveSettingsSection('jobs-ai', { isAdmin: false, adminReady: true }), 'storage')
  assert.equal(resolveSettingsSection('jobs-ai', { isAdmin: false, adminReady: false }), 'jobs')
  assert.equal(resolveSettingsSection('compression', { isAdmin: false, adminReady: true }), 'compression')
  assert.equal(resolveSettingsSection('', { isAdmin: true, adminReady: true }), 'storage')
  assert.equal(resolveSettingsSection('unknown', { isAdmin: true, adminReady: true }), 'storage')
  assert.equal(isAdminHash('profile'), false)
  assert.equal(isAdminHash('workers'), true)
})

test('compression tabs have navigable owner-only hashes and legacy all uses a concrete tab', () => {
  assert.deepEqual([...compressionTabs], ['settings', 'review', 'history'])
  for (const tab of compressionTabs) {
    const hash = compressionHash(tab)
    assert.equal(compressionTabForHash(hash), tab)
    assert.equal(parseSettingsHash(hash).tab, 'compression')
    assert.equal(resolveSettingsSection(hash, { isAdmin: true, adminReady: true }), 'processing')
    assert.equal(resolveSettingsSection(hash, { isAdmin: false, adminReady: true }), 'compression')
  }
  assert.equal(compressionTabForHash('#compression/review'), 'review')
  const administration = read('../src/modules/settings/administration.tsx')
  assert.match(administration, /filters\.includes\(filter\) \? filter : 'thumbnails'/)
  assert.doesNotMatch(administration, /effectiveFilter === 'all'/)
})

test('administration wires Processing tabs and Workers/Jobs filters through navigation helpers', () => {
  const administration = read('../src/modules/settings/administration.tsx')
  const settingsPage = read('../src/pages/SettingsPage.tsx')
  for (const expected of [
    "processingTabsFor(aiAvailable)",
    "adminFiltersFor(aiAvailable)",
    "filteredHash(section, filter)",
    "processingTabHref(id)",
    "extensionPanel",
    "AdminExtension panel={extensionPanel}",
    "MediaProcessing",
    "MediaWorkers",
    "MediaJobs",
    "CompressionWorkersAdmin",
    "CompressionJobsAdmin",
  ]) assert.ok(administration.includes(expected), `administration expected ${expected}`)
  assert.doesNotMatch(administration, /Machine learning|Media processing'/)
  assert.match(settingsPage, /resolveSettingsSection/)
  assert.doesNotMatch(settingsPage, /settings-subnav|processingHash|filteredHash/)
})
