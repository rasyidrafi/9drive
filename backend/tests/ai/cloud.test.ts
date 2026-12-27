import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import {
  classifyCloud,
  cloudConfigSchema,
  cloudModels,
  type CloudConfig,
} from '../../src/modules/ai/cloud.js'
import { DEFAULT_TAXONOMY_V1 } from '../../src/modules/ai/taxonomy/seed.js'
import { parseTaxonomyDocument } from '../../src/modules/ai/taxonomy/types.js'
import { validateAgainstTaxonomy } from '../../src/modules/ai/taxonomy/validate-result.js'

const taxonomy = parseTaxonomyDocument(DEFAULT_TAXONOMY_V1)
// 1x1 transparent PNG; only the magic/format is inspected by the adapters.
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M/wHwAF/gL+X2NDNwAAAABJRU5ErkJggg==',
  'base64',
)
const KEY = 'fixture-secret-key'

type Call = { url: string; method: string; init: RequestInit; body: any }
type Handler = (call: Call) => Response | Promise<Response>

function installFetch(t: TestContext, handler: Handler): Call[] {
  const original = globalThis.fetch
  const calls: Call[] = []
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    let body: unknown
    if (typeof init?.body === 'string') body = JSON.parse(init.body)
    const call: Call = { url: String(input), method: init?.method ?? 'GET', init: init ?? {}, body }
    calls.push(call)
    return handler(call)
  }) as typeof fetch
  t.after(() => { globalThis.fetch = original })
  return calls
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

function choice(criteria: Record<string, string>, preferred: string) {
  const keys = Object.keys(criteria)
  const chosen = keys.includes(preferred) ? preferred : keys[0]
  const probabilities: Record<string, number> = {}
  const other = Math.max(0, 1 - 0.8)
  const remainder = keys.length > 1 ? other / (keys.length - 1) : 0
  for (const key of keys) probabilities[key] = key === chosen ? (keys.length === 1 ? 1 : 0.8) : remainder
  return { type: 'choice', choice: chosen, probabilities, confidence: 0.8 }
}

function fixtureAnswers(questions: Record<string, any>, rootId = 'animal', childId = 'dog') {
  const answers: Record<string, any> = {}
  for (const [id, question] of Object.entries(questions)) {
    if (id === 'root') answers[id] = choice(question.criteria, rootId)
    else answers[id] = choice(question.criteria, id === `child_${rootId}` ? childId : Object.keys(question.criteria)[0])
  }
  return answers
}

function dynamicHandler(t: TestContext, wrapCloudflare = false): Call[] {
  return installFetch(t, call => {
    const payload = {
      model: call.body.model,
      answers: fixtureAnswers(call.body.questions),
      usage: { input_tokens: 10, output_tokens: 0 },
    }
    return json(200, wrapCloudflare && call.url.includes('api.cloudflare.com') ? { success: true, result: payload } : payload)
  })
}

function configFor(model: typeof cloudModels[number]): CloudConfig {
  if (model.provider === 'cloudflare') {
    return { provider: 'cloudflare', modelId: model.modelId, apiKey: KEY, accountId: 'account123' }
  }
  if (model.provider === 'custom') {
    return {
      provider: 'custom', modelId: 'fixture-model', modelName: 'Fixture model',
      baseUrl: 'https://custom.test', apiKey: KEY,
    }
  }
  return { provider: model.provider as CloudConfig['provider'], modelId: model.modelId, apiKey: KEY }
}

test('an aborted scheduled lease does not send a preview to the cloud provider', async t => {
  const calls = dynamicHandler(t)
  await assert.rejects(classifyCloud(configFor(cloudModels[0]), { image: PNG, taxonomy, signal: AbortSignal.abort() }),
    /Cloud classification request failed/)
  assert.equal(calls.length, 0)
})

test('cloudModels covers every requested provider/model and excludes retired Nace v1.1', () => {
  const byProvider = new Map<string, typeof cloudModels>()
  for (const model of cloudModels) {
    const rows = byProvider.get(model.provider) ?? []
    rows.push(model)
    byProvider.set(model.provider, rows)
  }
  assert.deepEqual(byProvider.get('google')?.map(m => m.modelId), ['gemini-decision-2', 'gemini-decision-1'])
  assert.deepEqual(byProvider.get('cloudflare')?.map(m => m.modelId), [
    '@cf/cloudflare/clef', '@cf/cloudflare/clef-flash', '@cf/cloudflare/clef-omni',
  ])
  assert.deepEqual(byProvider.get('liquid')?.map(m => m.modelId), ['d1.3-ultra', 'd1.3', 'd1.2-ultra', 'd1.2'])
  assert.deepEqual(byProvider.get('typesafe')?.map(m => m.modelId), ['jev-1.14.0', 'jev-1.16.0'])
  assert.deepEqual(byProvider.get('nace')?.map(m => m.modelId), ['drex-max-v2.5', 'drex-max-v2'])
  assert.ok(cloudModels.every(m => !m.modelId.includes('v1.1')))
  assert.ok(byProvider.get('cloudflare')?.every(m => m.fields.includes('accountId')))
  const custom = cloudModels.find(m => m.provider === 'custom')
  assert.ok(custom)
  assert.deepEqual(custom.fields, ['baseUrl', 'modelId', 'modelName'])
  assert.ok(byProvider.get('typesafe')?.every(m => typeof m.notice === 'string' && m.notice.includes('TypeSafe-Danger-Zone-Images')))
})

test('cloudConfigSchema enforces provider-specific required fields and rejects unsafe URLs/models', () => {
  const base = { provider: 'google', modelId: 'gemini-decision-2', apiKey: KEY }
  assert.equal(cloudConfigSchema.safeParse(base).success, true)
  assert.equal(cloudConfigSchema.safeParse({ ...base, extra: true }).success, false)
  assert.equal(cloudConfigSchema.safeParse({ ...base, modelId: 'gemini-decision-9' }).success, false)
  assert.equal(cloudConfigSchema.safeParse({ provider: 'nace', modelId: 'drex-max-v1.1', apiKey: KEY }).success, false)
  assert.equal(cloudConfigSchema.safeParse({ provider: 'cloudflare', modelId: '@cf/cloudflare/clef', apiKey: KEY }).success, false)
  assert.equal(cloudConfigSchema.safeParse({
    provider: 'cloudflare', modelId: '@cf/cloudflare/clef', apiKey: KEY, accountId: 'account123',
  }).success, true)
  assert.equal(cloudConfigSchema.safeParse({ ...base, provider: 'custom' }).success, false)
  assert.equal(cloudConfigSchema.safeParse({
    provider: 'custom', modelId: 'm1', modelName: 'Model', baseUrl: 'not-a-url', apiKey: KEY,
  }).success, false)
  assert.equal(cloudConfigSchema.safeParse({
    provider: 'custom', modelId: 'm1', modelName: 'Model', baseUrl: 'http://custom.test', apiKey: KEY,
  }).success, false)
  const blockedUrls = [
    'https://localhost/v1', 'https://127.0.0.1', 'https://[::1]', 'https://169.254.169.254',
    'https://10.0.0.5', 'https://172.16.0.1', 'https://192.168.1.2', 'https://metadata.google.internal',
    'https://user:pass@custom.test', 'https://custom.test/?q=1', 'https://custom.test/#x',
  ]
  for (const baseUrl of blockedUrls) {
    assert.equal(cloudConfigSchema.safeParse({
      provider: 'custom', modelId: 'm1', modelName: 'Model', baseUrl, apiKey: KEY,
    }).success, false, baseUrl)
  }
  assert.equal(cloudConfigSchema.safeParse({ ...base, apiKey: 'has space' }).success, false)
  assert.equal(cloudConfigSchema.safeParse({ ...base, accountId: 'account123' }).success, false)
  assert.equal(cloudConfigSchema.safeParse({ ...base, baseUrl: 'https://custom.test' }).success, false)
})

test('every cloud model adapter sends the documented request and returns a verified taxonomy result', async (t) => {
  for (const model of cloudModels) {
    await t.test(`${model.provider} ${model.modelId}`, async (t) => {
      const calls = dynamicHandler(t, true)
      const result = await classifyCloud(configFor(model), { image: PNG, taxonomy })
      assert.deepEqual(result, {
        taxonomyVersion: 1,
        labels: [{ label: 'animal', score: 0.8, children: [{ label: 'dog', score: 0.8 }] }],
      })
      assert.doesNotThrow(() => validateAgainstTaxonomy(taxonomy, result))
      assert.equal(calls.length, 1)
      const call = calls[0]
      assert.equal(call.method, 'POST')
      assert.equal(call.init.redirect, 'error')
      assert.ok(call.init.signal instanceof AbortSignal)
      assert.ok('dispatcher' in call.init && call.init.dispatcher)
      assert.ok(call.body.questions.root)
      assert.ok(call.body.questions.child_animal)
      assert.equal(call.init.headers && (call.init.headers as Record<string, string>)['content-type'], 'application/json')

      const headers = new Headers(call.init.headers)
      const pngBase64 = PNG.toString('base64')
      const dataUrl = `data:image/png;base64,${pngBase64}`
      if (model.provider === 'google') {
        assert.equal(call.url, 'https://generativelanguage.googleapis.com/v1beta/decisions')
        assert.equal(headers.get('x-goog-api-key'), KEY)
        assert.equal(headers.get('authorization'), null)
        assert.equal(call.body.model, model.modelId)
        assert.deepEqual(call.body.input, [
          { type: 'text', text: 'Classify the attached image using the taxonomy categories in the questions.' },
          { type: 'image', data: pngBase64, mime_type: 'image/png' },
        ])
      } else if (model.provider === 'cloudflare') {
        assert.equal(call.url, `https://api.cloudflare.com/client/v4/accounts/account123/ai/run/${model.modelId}`)
        assert.equal(headers.get('authorization'), `Bearer ${KEY}`)
        const selector = model.modelId.split('/').pop()
        assert.equal(call.body.model, selector)
        assert.deepEqual(call.body.images, [dataUrl])
      } else if (model.provider === 'liquid') {
        assert.equal(call.url, 'https://api.liquid.ai/decisions/v1/systemone')
        assert.equal(headers.get('authorization'), `Bearer ${KEY}`)
        assert.deepEqual(call.body.images, [dataUrl])
        assert.equal(call.body.model, model.modelId)
      } else if (model.provider === 'typesafe') {
        assert.equal(call.url, 'https://api.typesafe.ai/v1/systemone')
        assert.equal(headers.get('authorization'), `Bearer ${KEY}`)
        assert.equal(headers.get('TypeSafe-Danger-Zone-Images'), 'true')
        assert.deepEqual(call.body.assets, {
          '9drive-classification-image': { type: 'image', format: 'png', data_base64: pngBase64 },
        })
        assert.deepEqual(call.body.state, { image: '9drive-classification-image' })
      } else if (model.provider === 'nace') {
        assert.equal(call.url, 'https://console.nace.ai/v1/systemone')
        assert.equal(headers.get('authorization'), `Bearer ${KEY}`)
        assert.equal(headers.get('TypeSafe-Danger-Zone-Images'), null)
        assert.deepEqual(call.body.images, [dataUrl])
        assert.equal(call.body.model, model.modelId)
      } else {
        assert.equal(call.url, 'https://custom.test/v1/systemone')
        assert.equal(headers.get('authorization'), `Bearer ${KEY}`)
        assert.deepEqual(call.body.images, [dataUrl])
        assert.equal(call.body.model, 'fixture-model')
      }
    })
  }
})

test('custom base URL supports prefixes and an already-complete /v1/systemone path', async (t) => {
  const calls = dynamicHandler(t)
  const base = {
    provider: 'custom', modelId: 'm1', modelName: 'M1', apiKey: KEY,
  } as const
  await classifyCloud({ ...base, baseUrl: 'https://custom.test/api' }, { image: PNG, taxonomy })
  await classifyCloud({ ...base, baseUrl: 'https://custom.test/api/' }, { image: PNG, taxonomy })
  await classifyCloud({ ...base, baseUrl: 'https://custom.test/api/v1' }, { image: PNG, taxonomy })
  await classifyCloud({ ...base, baseUrl: 'https://custom.test/api/v1/systemone/' }, { image: PNG, taxonomy })
  assert.deepEqual(calls.map(call => call.url), [
    'https://custom.test/api/v1/systemone',
    'https://custom.test/api/v1/systemone',
    'https://custom.test/api/v1/systemone',
    'https://custom.test/api/v1/systemone',
  ])
})

test('provider errors, oversized responses and invalid answers fail without revealing secrets', async (t) => {
  const config: CloudConfig = { provider: 'google', modelId: 'gemini-decision-2', apiKey: KEY }
  installFetch(t, () => json(401, { error: `bad key ${KEY}` }))
  await assert.rejects(classifyCloud(config, { image: PNG, taxonomy }), (error: Error) => {
    assert.ok(error.message.includes('HTTP 401'))
    assert.equal(error.message.includes(KEY), false)
    return true
  })

  await t.test('oversized response', async (t) => {
    installFetch(t, () => json(200, { answers: {}, padding: 'x'.repeat(1_100_000) }))
    await assert.rejects(classifyCloud(config, { image: PNG, taxonomy }), /response too large/)
  })

  await t.test('malformed choice probability', async (t) => {
    installFetch(t, call => json(200, {
      answers: { ...fixtureAnswers(call.body.questions), root: {
        type: 'choice', choice: 'animal', probabilities: { animal: 2 },
      } },
    }))
    await assert.rejects(classifyCloud(config, { image: PNG, taxonomy }), /response was invalid/)
  })

  await t.test('rejects empty, unknown-format and oversize images before fetch', async (t) => {
    const calls = installFetch(t, () => { throw new Error('must not fetch') })
    await assert.rejects(classifyCloud(config, { image: Buffer.alloc(0), taxonomy }))
    await assert.rejects(classifyCloud(config, { image: Buffer.from('not an image'), taxonomy }))
    const cloudflare: CloudConfig = {
      provider: 'cloudflare', modelId: '@cf/cloudflare/clef', apiKey: KEY, accountId: 'account123',
    }
    await assert.rejects(classifyCloud(cloudflare, { image: Buffer.concat([PNG, Buffer.alloc(4 * 1024 * 1024)]), taxonomy }))
    assert.equal(calls.length, 0)
  })
})

test('invalid configuration and taxonomy are rejected without requests', async (t) => {
  const calls = installFetch(t, () => { throw new Error('must not fetch') })
  await assert.rejects(classifyCloud(
    { provider: 'cloudflare', modelId: '@cf/cloudflare/clef', apiKey: KEY } as CloudConfig,
    { image: PNG, taxonomy },
  ), /Invalid cloud configuration/)
  await assert.rejects(classifyCloud(
    { provider: 'google', modelId: 'gemini-decision-2', apiKey: KEY },
    { image: PNG, taxonomy: { ...taxonomy, version: 0 } as never },
  ), /Invalid taxonomy/)
  assert.equal(calls.length, 0)
})
