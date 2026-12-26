import assert from 'node:assert/strict'
import test from 'node:test'
import {
  runChoices, policyPresets, registeredForTask, buildCloudConfig, cloudCronPresets, cloudFieldLabel, cloudModelFields, cloudModelKey,
  cloudModelNotice, cloudProviderLabel, createMachineLearningApi, findCloudModel, isRetiredCloudModel,
} from '../../src/modules/ai/machine-learning.ts'

const models = [
  { provider: 'google', modelId: 'gemini-decision-2', modelName: 'Gemini Decision 2', fields: [] },
  { provider: 'cloudflare', modelId: '@cf/cloudflare/clef', modelName: 'Clef', fields: ['accountId'] },
  { provider: 'custom', modelId: 'custom', modelName: 'Custom endpoint', fields: ['baseUrl', 'modelId', 'modelName'] },
]

test('built-in APIs use /builtins, omit task for the all-local toggle, keep external workers optional and never send consent', async () => {
  const calls = []
  const api = createMachineLearningApi(async (path, options) => {
    calls.push([path, options])
    return options?.method ? undefined : { local: [], cloudModels: [], cloud: null }
  })
  const { signal } = new AbortController()
  await api.workers(signal)
  await api.workers(signal, true)
  await api.externalWorkers(signal)
  await api.builtins(signal)
  await api.setBuiltin('image.classification', false)
  await api.setBuiltin(undefined, true)
  await api.saveCloud({ provider: 'google', modelId: 'gemini-decision-2', apiKey: 'fresh-key', cron: '0 2 * * *' })
  await api.deleteCloud()
  assert.deepEqual(calls.map(([url, options]) => [url, options?.method ?? 'GET', options?.body && JSON.parse(options.body)]), [
    ['/system/ai/workers', 'GET', undefined],
    ['/system/ai/workers?external=true', 'GET', undefined],
    ['/system/ai/workers?external=true', 'GET', undefined],
    ['/system/ai/builtins', 'GET', undefined],
    ['/system/ai/builtins', 'PATCH', { task: 'image.classification', enabled: false }],
    ['/system/ai/builtins', 'PATCH', { enabled: true }],
    ['/system/ai/builtins/cloud', 'PUT', { provider: 'google', modelId: 'gemini-decision-2', apiKey: 'fresh-key', cron: '0 2 * * *' }],
    ['/system/ai/builtins/cloud', 'DELETE', undefined],
  ])
  assert.equal(calls[0][1].cache, 'no-store')
  assert.equal(calls[3][1].cache, 'no-store')
  assert.equal(calls[3][1].signal, signal)
  for (const [, options] of calls) assert.equal(JSON.stringify(options?.body ?? '').includes('consent'), false)
  assert.equal('consent' in JSON.parse(calls[6][1].body), false)
})

test('cloud cron presets match the approved local UTC options', () => {
  assert.deepEqual(cloudCronPresets.map(({ value, label }) => [value, label]), [
    ['0 2 * * *', 'Daily at 02:00'],
    ['0 * * * *', 'Every hour'],
    ['0 */6 * * *', 'Every 6 hours'],
    ['0 2 * * 0', 'Sundays at 02:00'],
  ])
})

test('provider-specific fields require Cloudflare Account ID and custom endpoint fields', () => {
  const cloudflare = models[1]
  const custom = models[2]
  assert.deepEqual(cloudModelFields(cloudflare), ['accountId'])
  assert.deepEqual(cloudModelFields({ provider: 'Cloudflare', fields: [] }), ['accountId'])
  assert.deepEqual(cloudModelFields(custom), ['baseUrl', 'modelId', 'modelName'])
  assert.deepEqual(cloudModelFields({ provider: 'custom', fields: [] }), ['baseUrl', 'modelId', 'modelName'])
  assert.equal(cloudFieldLabel('accountId', 'cloudflare'), 'Cloudflare Account ID')
  assert.equal(cloudFieldLabel('baseUrl', 'custom'), 'Base URL')
  assert.equal(cloudProviderLabel('typesafe'), 'TypeSafe')
  assert.equal(cloudModelKey(cloudflare), 'cloudflare:@cf/cloudflare/clef')
  assert.equal(findCloudModel(models, { provider: 'Cloudflare', modelId: '@cf/cloudflare/clef' })?.modelName, 'Clef')
  // Stored fields are always normalized without mutating the catalog entry.
  assert.deepEqual(cloudflare.fields, ['accountId'])
})

test('cloud payload validates required fields, trims values, validates URL/IDs and never reuses or includes stored keys', () => {
  const google = models[0]
  const cloudflare = models[1]
  const custom = models[2]
  const base = { apiKey: ' fresh-key ', cron: '0 2 * * *', fields: {} }
  assert.match(buildCloudConfig(google, { ...base, apiKey: '  ' }), /API key/)
  assert.match(buildCloudConfig(google, { ...base, fields: {}, apiKey: 'has space' }), /invalid/)
  assert.match(buildCloudConfig(google, { ...base, cron: '* * * * *' }), /schedule/)
  const standard = buildCloudConfig(google, base)
  assert.deepEqual(standard, { provider: 'google', modelId: 'gemini-decision-2', apiKey: 'fresh-key', cron: '0 2 * * *' })
  assert.equal('consent' in standard, false)
  assert.match(buildCloudConfig(cloudflare, base), /Cloudflare Account ID is required/)
  assert.match(buildCloudConfig(cloudflare, { ...base, fields: { accountId: 'bad id' } }), /Account ID/)
  assert.deepEqual(buildCloudConfig(cloudflare, { ...base, fields: { accountId: 'account_123' } }), {
    provider: 'cloudflare', modelId: '@cf/cloudflare/clef', apiKey: 'fresh-key', cron: '0 2 * * *', accountId: 'account_123',
  })
  assert.match(buildCloudConfig(custom, base), /Base URL is required|Base URL/)
  assert.match(buildCloudConfig(custom, { ...base, fields: { baseUrl: 'http://example.com', modelId: 'vision-v1', modelName: 'My classifier' } }), /HTTPS/)
  assert.match(buildCloudConfig(custom, { ...base, fields: { baseUrl: 'https://localhost', modelId: 'vision-v1', modelName: 'My classifier' } }), /HTTPS/)
  assert.match(buildCloudConfig(custom, { ...base, fields: { baseUrl: 'https://api.example.com', modelId: '', modelName: 'My classifier' } }), /Model ID/)
  assert.match(buildCloudConfig(custom, { ...base, fields: { baseUrl: 'https://api.example.com', modelId: 'vision-v1', modelName: '' } }), /Model name/)
  assert.deepEqual(buildCloudConfig(custom, {
    ...base,
    fields: { baseUrl: ' https://api.example.com ', modelId: ' vision-v1 ', modelName: ' My classifier ' },
  }), {
    provider: 'custom', modelId: 'vision-v1', apiKey: 'fresh-key', cron: '0 2 * * *', modelName: 'My classifier', baseUrl: 'https://api.example.com',
  })
})

test('retired cloud models are disabled and notices are preserved', () => {
  const retired = { provider: 'nace', modelId: 'drex-max-v1.1', modelName: 'Drex Max v1.1 · Retired', fields: [] }
  assert.equal(isRetiredCloudModel(retired), true)
  assert.match(buildCloudConfig(retired, { apiKey: 'k', cron: '0 2 * * *', fields: {} }), /retired/i)
  const noticed = { provider: 'typesafe', modelId: 'jev-1.14.0', modelName: 'Jev 1.14', fields: [], notice: 'Image input is experimental.' }
  assert.equal(cloudModelNotice(noticed), 'Image input is experimental.')
})

test('active local grants take precedence over duplicate catalogue presets and disappear on pause', () => {
  const face = { task: 'face.analysis', enabled: true, workerId: 'face', modelName: 'YuNet + EdgeFace-S GAMMA', modelId: 'nine-drive/yunet-edgeface-s-gamma', modelRevision: 'yunet23mar-edgeface-s-gamma-v1' }
  const embedding = { task: 'image.embedding', enabled: true, workerId: 'embed', modelName: 'Installed embedding', modelId: 'example/embedding', modelRevision: 'v3' }
  for (const worker of [face, embedding]) {
    const choices = policyPresets(worker.task, [face, embedding])
    assert.equal(choices[0].builtin, true)
    assert.equal(choices[0].label, worker.modelName)
    assert.equal(choices[0].modelId, worker.modelId)
    assert.equal(choices[0].modelRevision, worker.modelRevision)
    assert.equal(choices.filter(p => p.modelId === worker.modelId && p.modelRevision === worker.modelRevision).length, 1)
    assert.ok(!policyPresets(worker.task, [{ ...worker, enabled: false }]).some(p => p.builtin))
  }
})

test('registered workers are counted once per task, including paused but not pending or revoked workers', () => {
  const task = 'image.ocr'
  const workers = ['active', 'paused', 'pending', 'revoked'].map(status => ({ status, grants: [{ task }, { task }] }))
  assert.deepEqual(registeredForTask(task, workers), workers.slice(0, 2))
  assert.deepEqual(registeredForTask('image.caption', workers), [])
})

const now = Date.parse('2026-12-25T14:00:00Z')
const worker = (id, grant) => ({ id, name: id, status: 'active', lastSeenAt: new Date(now).toISOString(), grants: [grant] })
const empty = { local: [], cloud: null, cloudModels: [] }
test('Run tasks always shows six rows, counts live workers once and queues by task', () => {
  const grant = { task: 'image.ocr', modelId: 'OCR', modelRevision: '1' }
  const one = worker('a', grant)
  const rows = runChoices({
    workers: [{ ...one, grants: [grant, grant] }, { ...one, status: 'paused' },
      { ...one, lastSeenAt: new Date(now - 120000).toISOString() }],
    policy: null, builtins: empty, now,
  })
  assert.equal(rows.length, 6)
  assert.equal(rows.filter(r => r.target).length, 1)
  const row = rows.find(r => r.target)
  assert.equal(row.badge, '1 Worker Available (OCR)')
  assert.deepEqual(row.target, { grant: { task: 'image.ocr' } })
  assert.equal(runChoices({ workers: [one, worker('b', grant)], policy: null, builtins: empty, now }).find(r => r.target).badge, '2 Workers Available')
})
for (const task of ['image.embedding', 'face.analysis']) test(`Run tasks requires saved ID and revision for ${task}`, () => {
  const grant = { task, modelId: 'demo', modelRevision: 'v1' }
  const policy = { tasks: [grant] }
  const wrong = [worker('different', { ...grant, modelId: 'Demo' }), worker('older', { ...grant, modelRevision: 'v0' })]
  const choice = (workers, saved) => runChoices({ workers, policy: saved, builtins: empty, now }).find(r => r.task === task)
  assert.equal(choice(wrong, policy).target, undefined)
  assert.equal(choice([worker('a', grant)], null).target, undefined)
  const match = choice([...wrong, worker('a', grant), worker('b', grant)], policy)
  assert.equal(match.badge, '2 Workers Match (demo)')
  assert.deepEqual(match.target, { workerId: 'a', grant })
})
