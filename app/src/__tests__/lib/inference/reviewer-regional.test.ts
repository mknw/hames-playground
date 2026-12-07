// @vitest-environment node
/** Independent layer-1 review fixtures. Synthetic configuration; loopback only. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { withRunFrame } from '@hames-ai/harness-patterns/run-frame.server'
import {
  assertInferenceDeploymentConfigured,
  assertEmbeddingProviderAllowed,
} from '../../../lib/inference/tier-config.server'
import { BEDROCK_EU_ENV, EU_PRIVATE_ENDPOINT_CONFIRMATIONS } from '../../fixtures/bedrock-eu'
import {
  assertBamlCallAllowed,
  clientOverrideFor,
  configureConsumerClients,
  configureInferencePolicy,
  resolveClientForRole,
  SWITCHED_FUNCTIONS_BY_ROLE,
  type BamlRole,
} from '@hames-ai/harness-baml/clients.server'
import { BEDROCK_EU_CLIENT_BY_ROLE } from '@hames-ai/harness-baml/anthropic-transport.server'
import { createJevTransport } from '@hames-ai/harness-baml/jev-decide.server'
import { createMemoryEmbedder, memoryEmbeddingConfig } from '../../../lib/memory/embedder.server'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

beforeEach(() => {
  for (const [k, v] of Object.entries({ ...BEDROCK_EU_ENV, ...EU_PRIVATE_ENDPOINT_CONFIRMATIONS }))
    vi.stubEnv(k, v)
  vi.stubEnv('INFERENCE_TIERS', '')
  vi.stubEnv('LARGE_LLM_ROUTE', 'modal')
  vi.stubEnv('LARGE_LLM_MODEL', 'qwen/synthetic-model')
  vi.stubEnv('LARGE_LLM_BASE_URL', 'https://chat.contoso.example/v1')
  vi.stubEnv('LARGE_LLM_API_KEY', 'synthetic-or-key')
  vi.stubEnv('SMALL_LLM_BASE_URL', 'https://small.contoso.example/v1')
  vi.stubEnv('SMALL_LLM_DECISIONS_URL', 'https://small.contoso.example/v1/systemone')
  vi.stubEnv('SMALL_LLM_API_KEY', 'synthetic-small-key')
  configureInferencePolicy({ defaultTier: () => 'self_deployed', assertTierReachable: () => {} })
})
afterEach(() => {
  configureConsumerClients(undefined)
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

it('EU mode refuses an explicit public private-tier route at boot', () => {
  vi.stubEnv('LARGE_LLM_ROUTE', 'openrouter')
  expect(() => assertInferenceDeploymentConfigured()).toThrow(/EU|OpenRouter|openrouter/)
})
it.each(['controller', 'router', 'screen'] as const)(
  'EU mode refuses the public private-tier %s route before a request',
  async (role) => {
    vi.stubEnv('LARGE_LLM_ROUTE', 'openrouter')
    await withRunFrame({ inference: { tier: 'self_deployed' } }, async () => {
      expect(() => clientOverrideFor(role)).toThrow(/EU|OpenRouter|openrouter/)
      expect(() => resolveClientForRole(role)).toThrow(/EU|OpenRouter|openrouter/)
      for (const fn of SWITCHED_FUNCTIONS_BY_ROLE[role] ?? []) {
        expect(() => assertBamlCallAllowed(fn, { client: 'LargeQwenOR' })).toThrow()
      }
    })
  },
)
it('ordinary direct transport preserves the explicit OpenRouter private-tier route', async () => {
  for (const k of Object.keys(BEDROCK_EU_ENV)) vi.stubEnv(k, '')
  vi.stubEnv('ANTHROPIC_TRANSPORT', 'direct')
  vi.stubEnv('LARGE_LLM_ROUTE', 'openrouter')
  vi.stubEnv('LARGE_LLM_BASE_URL', 'https://openrouter.ai/api/v1')
  expect(() => assertInferenceDeploymentConfigured()).not.toThrow()
  await withRunFrame({ inference: { tier: 'self_deployed' } }, async () => {
    expect(clientOverrideFor('controller')).toEqual({ client: 'LargeQwenOR' })
    expect(resolveClientForRole('controller')).toBe('LargeQwenOR')
    expect(() => assertBamlCallAllowed('LoopController', { client: 'LargeQwenOR' })).not.toThrow()
  })
})

const roles = Object.keys(BEDROCK_EU_CLIENT_BY_ROLE) as BamlRole[]
describe('reviewer independent EU options matrix', () => {
  it.each(roles)(
    'rejects redefinition and public selection for role %s in calls and budgets',
    async (role) => {
      await withRunFrame({ inference: { tier: 'anthropic' } }, async () => {
        const allowed = BEDROCK_EU_CLIENT_BY_ROLE[role]
        for (const bag of [
          { client: 'DescribeAnthropic' },
          { client: allowed, env: {} },
          { client: allowed, clientRegistry: {} },
        ]) {
          configureConsumerClients(() => bag as never)
          expect(() => clientOverrideFor(role)).toThrow(/before any request/)
          expect(() => resolveClientForRole(role)).toThrow(/before any request/)
          for (const fn of SWITCHED_FUNCTIONS_BY_ROLE[role] ?? [])
            expect(() => assertBamlCallAllowed(fn, bag)).toThrow()
        }
      })
    },
  )
})

const spec = {
  key: 'reviewer-redirect',
  fields: {
    accept: {
      key: 'accept',
      question: 'Accept?',
      labels: [
        { id: 'yes', description: 'Yes' },
        { id: 'no', description: 'No' },
      ],
    },
  },
} as const
it('decision transport refuses a real HTTP redirect with zero delivery to its receiver', async () => {
  let delivered = 0
  const receiver = createServer((req, res) => {
    delivered++
    req.resume()
    res.writeHead(500)
    res.end('must never receive')
  })
  await new Promise<void>((r) => receiver.listen(0, '127.0.0.1', r))
  const origin = createServer((req, res) => {
    req.resume()
    res.writeHead(307, {
      location: `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/receiver`,
    })
    res.end()
  })
  await new Promise<void>((r) => origin.listen(0, '127.0.0.1', r))
  try {
    const fetcher = vi.fn<typeof fetch>((_, init) =>
      fetch(`http://127.0.0.1:${(origin.address() as AddressInfo).port}/v1/systemone`, init),
    )
    await expect(
      withRunFrame({ inference: { tier: 'anthropic' } }, () =>
        createJevTransport({ fetch: fetcher }).decideAll({ spec, state: 'Contoso redirect probe' }),
      ),
    ).rejects.toThrow(/request failed/)
    expect(fetcher).toHaveBeenCalledOnce()
    expect(delivered).toBe(0)
  } finally {
    for (const s of [origin, receiver]) {
      s.closeAllConnections()
      await new Promise<void>((r, j) => s.close((e) => (e ? j(e) : r())))
    }
  }
})
it('decision transport redacts a fetch error and its persisted event', async () => {
  const key = BEDROCK_EU_ENV.ANTHROPIC_EU_DECISIONS_API_KEY
  const fetcher = vi.fn<typeof fetch>(async () => {
    throw Error(`synthetic failure ${key}`)
  })
  let failure: unknown
  try {
    await withRunFrame({ inference: { tier: 'anthropic' } }, () =>
      createJevTransport({ fetch: fetcher }).decideAll({ spec, state: 'Contoso' }),
    )
  } catch (e) {
    failure = e
  }
  expect(failure).toBeInstanceOf(Error)
  expect(String(failure)).not.toContain(key)
  expect(JSON.stringify(failure)).not.toContain(key)
  expect(fetcher).toHaveBeenCalledOnce()
})

it('independent literals pin every public-tier EU role and budget client', async () => {
  const expected = {
    controller: 'ControllerBedrockEu',
    planner: 'PlannerBedrockEu',
    critic: 'CriticBedrockEu',
    compactExecution: 'SynthesizerBedrockEu',
    router: 'RouterBedrockEu',
    describe: 'DescribeBedrockEu',
    screen: 'DescribeBedrockEu',
    decide: 'EuSystemOne',
    orgDraft: 'ControllerBedrockEu',
  } as const
  await withRunFrame({ inference: { tier: 'anthropic' } }, async () => {
    for (const [role, client] of Object.entries(expected)) {
      expect(clientOverrideFor(role as BamlRole)).toEqual({ client })
      expect(resolveClientForRole(role as BamlRole)).toBe(client)
    }
  })
})

it.each(['openai', 'openrouter'])(
  'Bedrock boot refuses outside embedding provider %s and memory still pins local',
  async (provider) => {
    vi.stubEnv('EMBEDDINGS_PROVIDER', provider)
    vi.stubEnv('EMBEDDINGS_LOCAL_URL', 'https://embeddings.contoso.example/v1')
    vi.stubEnv('EMBEDDINGS_LOCAL_MODEL', 'synthetic-embedder')
    expect(() => assertEmbeddingProviderAllowed()).toThrow(/outside/)
    expect(memoryEmbeddingConfig()).toMatchObject({
      provider: 'local',
      baseUrl: 'https://embeddings.contoso.example/v1',
    })
    const fetcher = vi.fn<typeof fetch>(async () =>
      Response.json({
        data: [{ index: 0, embedding: Array(1024).fill(0.1) }],
        model: 'synthetic-embedder',
        usage: { prompt_tokens: 2, total_tokens: 2 },
      }),
    )
    vi.stubGlobal('fetch', fetcher)
    try {
      expect(await createMemoryEmbedder().documents(['Contoso memory'])).toHaveLength(1)
      expect(fetcher).toHaveBeenCalledOnce()
      expect(fetcher.mock.calls[0][0]).toBe('https://embeddings.contoso.example/v1/embeddings')
    } finally {
      vi.unstubAllGlobals()
    }
  },
)

it('configuration refusals omit credential values from errors', () => {
  vi.stubEnv('ANTHROPIC_EU_DECISIONS_URL', '')
  let failure: unknown
  try {
    assertInferenceDeploymentConfigured()
  } catch (e) {
    failure = e
  }
  expect(failure).toBeInstanceOf(Error)
  for (const key of [
    'ANTHROPIC_BEDROCK_ACCESS_KEY_ID',
    'ANTHROPIC_BEDROCK_SECRET_ACCESS_KEY',
    'ANTHROPIC_EU_DECISIONS_API_KEY',
  ] as const) {
    expect(String(failure)).not.toContain(BEDROCK_EU_ENV[key])
    expect(JSON.stringify(failure)).not.toContain(BEDROCK_EU_ENV[key])
  }
})
