// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { withRunFrame } from '@hames-ai/harness-patterns/run-frame.server'
import { createJevTransport } from '@hames-ai/harness-baml/jev-decide.server'
import type { AnyDecisionSpec, MixedDecisionSet } from '@hames-ai/harness-patterns/types'
import '../../../lib/inference/config.server'
import { BEDROCK_EU_ENV } from '../../fixtures/bedrock-eu'

const spec = {
  key: 'eu-contract',
  fields: {
    choice: {
      key: 'choice',
      question: 'Which?',
      labels: [
        { id: 'yes', description: 'Yes' },
        { id: 'no', description: 'No' },
      ],
    },
    score: {
      key: 'score',
      type: 'score',
      question: 'How much?',
      levels: [
        { id: 'low', description: 'Low' },
        { id: 'high', description: 'High' },
      ],
    },
    noul: { key: 'noul', type: 'noul', question: 'Is it true?' },
  },
} as const satisfies MixedDecisionSet<Record<string, AnyDecisionSpec>>
const response = {
  answers: {
    choice: { type: 'choice', probabilities: { yes: 0.73, no: 0.27 }, confidence: 0.73 },
    score: {
      type: 'score',
      score: 0.62,
      probabilities: { '0': 0.38, '1': 0.62 },
      confidence: 0.62,
    },
    noul: { type: 'noul', noul: 0.81 },
  },
  usage: { input_tokens: 10, cost: 0.0001 },
}
beforeEach(() => {
  for (const [k, v] of Object.entries(BEDROCK_EU_ENV)) vi.stubEnv(k, v)
  vi.stubEnv('INFERENCE_TIERS', '')
  vi.stubEnv('JEV_DECISIONS_URL', 'https://openrouter.ai/api/alpha/decisions')
  vi.stubEnv('JEV_DECISIONS_API_KEY', 'synthetic-legacy-key')
})
afterEach(() => vi.unstubAllEnvs())
const eu = <T>(fn: () => Promise<T>) => withRunFrame({ inference: { tier: 'anthropic' } }, fn)

it('sends one request only to the explicit EU systemone route and preserves every probability', async () => {
  const fetcher = vi.fn<typeof fetch>(async () => Response.json(response))
  const { decideAll } = createJevTransport({ fetch: fetcher })
  const result = await eu(() => decideAll({ spec, state: 'Contoso state' }))
  expect(fetcher).toHaveBeenCalledOnce()
  const [url, init] = fetcher.mock.calls[0]
  expect(url).toBe(BEDROCK_EU_ENV.ANTHROPIC_EU_DECISIONS_URL)
  expect(init?.headers).toMatchObject({
    authorization: `Bearer ${BEDROCK_EU_ENV.ANTHROPIC_EU_DECISIONS_API_KEY}`,
  })
  expect(init?.redirect).toBe('error')
  expect(JSON.parse(init?.body as string).questions).toMatchObject({
    choice: { type: 'choice' },
    score: { type: 'score' },
    noul: { type: 'noul' },
  })
  expect(result.fields.choice.probs).toEqual({ yes: 0.73, no: 0.27 })
  expect(result.fields.score.probs).toEqual({ low: 0.38, high: 0.62 })
  expect(result.fields.noul.probs.true).toBe(0.81)
  expect(result.fields.choice.llmCall?.clientName).toBe('EuSystemOne')
  expect(result.fields.choice.llmCall?.metrics?.basis).toBe('provider')
  expect(JSON.stringify(result)).not.toContain('synthetic-')
})

it.each([
  'ANTHROPIC_EU_DECISIONS_URL',
  'ANTHROPIC_EU_DECISIONS_API_KEY',
  'ANTHROPIC_EU_DECISIONS_EU_CONFIRMED',
  'ANTHROPIC_EU_DECISIONS_ZDR_CONFIRMED',
])('refuses missing %s without inheriting legacy Jev config', async (key) => {
  vi.stubEnv(key, '')
  const fetcher = vi.fn<typeof fetch>()
  await expect(
    eu(() => createJevTransport({ fetch: fetcher }).decideAll({ spec, state: 'Contoso' })),
  ).rejects.toThrow(key)
  expect(fetcher).not.toHaveBeenCalled()
})

it.each([302, 403, 500])(
  'does not retry or fall back on HTTP %s, and redacts echoed credentials',
  async (status) => {
    const fetcher = vi.fn<typeof fetch>(
      async () =>
        new Response(BEDROCK_EU_ENV.ANTHROPIC_EU_DECISIONS_API_KEY, {
          status,
          headers: { location: 'https://openrouter.ai/v1/systemone' },
        }),
    )
    let failure: unknown
    try {
      await eu(() => createJevTransport({ fetch: fetcher }).decideAll({ spec, state: 'Contoso' }))
    } catch (e) {
      failure = e
    }
    expect(failure).toBeInstanceOf(Error)
    expect(String(failure)).toContain(`HTTP ${status}`)
    expect(String(failure)).not.toContain(BEDROCK_EU_ENV.ANTHROPIC_EU_DECISIONS_API_KEY)
    expect(fetcher).toHaveBeenCalledOnce()
  },
)

it('rejects invalid decision bodies without a second provider call', async () => {
  const fetcher = vi.fn<typeof fetch>(async () => Response.json({ answers: {} }))
  await expect(
    eu(() => createJevTransport({ fetch: fetcher }).decideAll({ spec, state: 'Contoso' })),
  ).rejects.toThrow(/probabilities/)
  expect(fetcher).toHaveBeenCalledOnce()
})

it.each([200, 403])(
  'redacts configured EU credentials in decision records and errors (HTTP %i)',
  async (status) => {
    vi.stubEnv('ANTHROPIC_BEDROCK_ACCESS_KEY_ID', 'ASIASYNTHETICEXAMPLE')
    vi.stubEnv('ANTHROPIC_BEDROCK_SESSION_TOKEN', 'synthetic-session-token')
    const secrets = ['ASIASYNTHETICEXAMPLE', 'synthetic-bedrock-secret', 'synthetic-session-token']
    const fetcher = vi.fn<typeof fetch>(async () =>
      Response.json({ ...response, diagnostic: secrets.join(' ') }, { status }),
    )
    let observed: unknown
    try {
      observed = await withRunFrame({ inference: { tier: 'anthropic' } }, () =>
        createJevTransport({ fetch: fetcher }).decideAll({ spec, state: 'Contoso' }),
      )
      expect(status).toBe(200)
    } catch (error) {
      expect(status).toBe(403)
      observed = error
    }
    expect(fetcher).toHaveBeenCalledOnce()
    for (const secret of secrets) {
      expect(String(observed).includes(secret)).toBe(false)
      expect(JSON.stringify(observed).includes(secret)).toBe(false)
    }
  },
)
