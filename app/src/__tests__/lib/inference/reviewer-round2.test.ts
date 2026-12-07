// @vitest-environment node
/** Independent layer-1 boundary characterization. No network except separate native witnesses. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { withRunFrame } from '@hames-ai/harness-patterns/run-frame.server'
import { assertAnthropicTransportConfigured } from '@hames-ai/harness-baml/anthropic-transport.server'
import {
  configureInferencePolicy,
  clientOverrideFor,
  resolveClientForRole,
} from '@hames-ai/harness-baml/clients.server'
import { createJevTransport } from '@hames-ai/harness-baml/jev-decide.server'
import { BEDROCK_EU_ENV, EU_PRIVATE_ENDPOINT_CONFIRMATIONS } from '../../fixtures/bedrock-eu'

const endpoints = [
  'LARGE_LLM_BASE_URL',
  'SMALL_LLM_BASE_URL',
  'SMALL_LLM_DECISIONS_URL',
  'EMBEDDINGS_LOCAL_URL',
] as const
beforeEach(() => {
  for (const [k, v] of Object.entries({ ...BEDROCK_EU_ENV, ...EU_PRIVATE_ENDPOINT_CONFIRMATIONS }))
    vi.stubEnv(k, v)
  for (const name of endpoints) vi.stubEnv(name, 'https://service.contoso.example/v1/systemone')
  vi.stubEnv('LARGE_LLM_ROUTE', 'modal')
  vi.stubEnv('SMALL_LLM_API_KEY', 'synthetic-private-key')
  vi.stubEnv('JEV_DECISIONS_URL', 'https://openrouter.ai/api/alpha/decisions')
  vi.stubEnv('JEV_DECISIONS_API_KEY', 'synthetic-public-key')
  configureInferencePolicy({ defaultTier: () => 'self_deployed', assertTierReachable: () => {} })
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

const rejectedHosts = [
  'OPENROUTER.AI',
  'api.openrouter.ai.',
  'openrouter%2Eai',
  'openrouter\u3002ai',
  'openrouter\uff0eai',
  'openrouter\uff61ai',
  'api.openrouter.ai:443',
  'api.openrouter.ai:8443',
  'API.OPENAI.COM',
  'api.anthropic.com.',
  'sub.api.typesafe.ai',
]
it.each(endpoints)('normalizes known-public hostname spellings for %s', (name) => {
  for (const host of rejectedHosts) {
    vi.stubEnv(name, `https://${host}/v1/systemone`)
    expect(() => assertAnthropicTransportConfigured(), host).toThrow(/EU transport refuses/)
  }
})

const confirmationHosts = [
  'service.contoso.example',
  '198.51.100.10',
  '[2001:db8::1]',
  'm\u00fcnchen.contoso.example',
  '\u043epenrouter.ai',
  'openrouter.ai.contoso.example',
  'localhost.contoso.example',
  '127.0.0.2',
  '127.0.0.1.contoso.example',
]
it.each(endpoints)(
  'remote hostname and IP aliases for %s still require explicit confirmation',
  (name) => {
    for (const host of confirmationHosts) {
      vi.stubEnv(name, `https://${host}:8443/v1/systemone`)
      vi.stubEnv(`${name}_EU_CONFIRMED`, '')
      expect(() => assertAnthropicTransportConfigured(), host).toThrow(/EU_CONFIRMED=1/)
      vi.stubEnv(`${name}_EU_CONFIRMED`, '1')
      expect(() => assertAnthropicTransportConfigured(), host).not.toThrow()
    }
  },
)
it.each(endpoints)(
  'canonical loopback spellings for %s remain inside the local exception',
  (name) => {
    for (const host of ['LOCALHOST', '127.1', '2130706433', '0x7f000001', '[0:0:0:0:0:0:0:1]']) {
      vi.stubEnv(name, `http://${host}:8095/v1/systemone`)
      vi.stubEnv(`${name}_EU_CONFIRMED`, '')
      expect(() => assertAnthropicTransportConfigured(), host).not.toThrow()
    }
  },
)
it('dedicated EU decisions normalize denylisted hosts and preserve their narrower documented boundary', () => {
  for (const host of [
    'API.TYPESAFE.AI',
    'api%2Etypesafe.ai',
    'api\u3002typesafe.ai',
    'openrouter\uff0eai',
    'sub.openrouter.ai',
    'openrouter.ai:443',
    'api.typesafe.ai.',
    'decisions.contoso.example:8443',
  ]) {
    vi.stubEnv('ANTHROPIC_EU_DECISIONS_URL', `https://${host}/v1/systemone`)
    expect(() => assertAnthropicTransportConfigured(), host).toThrow(/ANTHROPIC_EU_DECISIONS_URL/)
  }
  // Operator assertions, not a DNS/provider discovery guarantee. No endpoint is contacted.
  for (const host of [
    'typesafe.ai',
    'sub.typesafe.ai',
    'api.openai.com',
    'api.anthropic.com',
    '198.51.100.10',
    '[2001:db8::1]',
    'm\u00fcnchen.contoso.example',
    '\u043epenrouter.ai',
  ]) {
    vi.stubEnv('ANTHROPIC_EU_DECISIONS_URL', `https://${host}/v1/systemone`)
    expect(() => assertAnthropicTransportConfigured(), host).not.toThrow()
    vi.stubEnv('ANTHROPIC_EU_DECISIONS_EU_CONFIRMED', '')
    expect(() => assertAnthropicTransportConfigured(), host).toThrow(/EU_CONFIRMED/)
    vi.stubEnv('ANTHROPIC_EU_DECISIONS_EU_CONFIRMED', '1')
  }
})

const spec = {
  key: 'independent-private',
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
const response = {
  answers: { accept: { type: 'choice', probabilities: { yes: 0.73, no: 0.27 }, confidence: 0.73 } },
  usage: { input_tokens: 3 },
}
it('private EU decisions retain their own endpoint and key and never fall back to public or EU-public decisions', async () => {
  const fetcher = vi.fn<typeof fetch>(async () => Response.json(response))
  const result = await withRunFrame({ inference: { tier: 'self_deployed' } }, () =>
    createJevTransport({ fetch: fetcher }).decideAll({ spec, state: 'Contoso' }),
  )
  expect(result.fields.accept.probs).toEqual({ yes: 0.73, no: 0.27 })
  expect(result.fields.accept.llmCall?.clientName).toBe('PrivateSystemOne')
  expect(fetcher).toHaveBeenCalledOnce()
  expect(fetcher.mock.calls[0][0]).toBe('https://service.contoso.example/v1/systemone')
  expect(fetcher.mock.calls[0][1]?.headers).toMatchObject({
    authorization: 'Bearer synthetic-private-key',
  })
  expect(fetcher.mock.calls[0][1]?.redirect).toBe('error')
  fetcher.mockClear()
  fetcher.mockResolvedValue(new Response('synthetic outage', { status: 500 }))
  await expect(
    withRunFrame({ inference: { tier: 'self_deployed' } }, () =>
      createJevTransport({ fetch: fetcher }).decideAll({ spec, state: 'Contoso' }),
    ),
  ).rejects.toThrow(/HTTP 500/)
  expect(fetcher).toHaveBeenCalledOnce()
  expect(fetcher.mock.calls[0][0]).toBe('https://service.contoso.example/v1/systemone')
  for (const key of ['SMALL_LLM_API_KEY', 'SMALL_LLM_DECISIONS_URL']) {
    const old = process.env[key]
    vi.stubEnv(key, '')
    fetcher.mockClear()
    await expect(
      withRunFrame({ inference: { tier: 'self_deployed' } }, () =>
        createJevTransport({ fetch: fetcher }).decideAll({ spec, state: 'Contoso' }),
      ),
    ).rejects.toThrow(key)
    expect(fetcher).not.toHaveBeenCalled()
    vi.stubEnv(key, old)
  }
})
it('direct mode keeps ordinary public private-endpoint compatibility without EU confirmations', async () => {
  for (const key of Object.keys(BEDROCK_EU_ENV)) vi.stubEnv(key, '')
  vi.stubEnv('ANTHROPIC_TRANSPORT', 'direct')
  for (const key of endpoints) {
    vi.stubEnv(key, 'https://api.openai.com/v1')
    vi.stubEnv(`${key}_EU_CONFIRMED`, '')
  }
  vi.stubEnv('LARGE_LLM_ROUTE', 'openrouter')
  vi.stubEnv('LARGE_LLM_MODEL', 'qwen/synthetic')
  expect(() => assertAnthropicTransportConfigured()).not.toThrow()
  await withRunFrame({ inference: { tier: 'self_deployed' } }, async () => {
    for (const role of ['controller', 'router', 'screen'] as const) {
      expect(clientOverrideFor(role)).toEqual({ client: 'LargeQwenOR' })
      expect(resolveClientForRole(role)).toBe('LargeQwenOR')
    }
  })
})

it('independent real 307 EU decision witness records zero receiver deliveries', async () => {
  let delivered = 0
  let originRequests = 0
  const receiver = createServer((req, res) => {
    delivered++
    req.resume()
    res.writeHead(500)
    res.end('synthetic receiver')
  })
  await new Promise<void>((r) => receiver.listen(0, '127.0.0.1', r))
  const origin = createServer((req, res) => {
    originRequests++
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
    let failure: unknown
    try {
      await withRunFrame({ inference: { tier: 'anthropic' } }, () =>
        createJevTransport({ fetch: fetcher }).decideAll({ spec, state: 'Contoso' }),
      )
    } catch (e) {
      failure = e
    }
    expect.soft(delivered).toBe(0)
    expect(originRequests).toBe(1)
    expect(fetcher).toHaveBeenCalledOnce()
    expect(String(failure)).toMatch(/request failed/)
  } finally {
    for (const server of [origin, receiver]) {
      server.closeAllConnections()
      await new Promise<void>((r, j) => server.close((e) => (e ? j(e) : r())))
    }
  }
})
