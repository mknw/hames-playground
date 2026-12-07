// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { BamlRuntime, BamlCtxManager, ClientRegistry } from '@boundaryml/baml'
import { BamlAsyncClient, b as generated } from '@hames-ai/harness-baml/baml_client/async_client'
import { getBamlFiles } from '@hames-ai/harness-baml/baml_client/inlinedbaml'
import {
  createActorControllerAdapter,
  createInjectionScreen,
} from '@hames-ai/harness-baml/baml-adapters.server'
import { b } from '@hames-ai/harness-baml/guarded-client.server'
import { withRunFrame } from '@hames-ai/harness-patterns/run-frame.server'
import {
  clientOverrideFor,
  configureInferencePolicy,
  limitsFor,
} from '@hames-ai/harness-baml/clients.server'
import '../../../lib/inference/config.server'
import { BEDROCK_EU_ENV } from '../../fixtures/bedrock-eu'

beforeEach(() => {
  for (const [k, v] of Object.entries(BEDROCK_EU_ENV)) vi.stubEnv(k, v)
  vi.stubEnv('BAML_LOG', 'off')
  vi.stubEnv('INFERENCE_TIERS', '')
  configureInferencePolicy({ defaultTier: () => 'self_deployed', assertTierReachable: () => {} })
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})
const args = [
  'Contoso',
  'answer',
  [],
  [],
  null,
  null,
  null,
  null,
  null,
  null,
  null,
] satisfies Parameters<BamlAsyncClient['LoopController']>
const answer = { reasoning: 'done', tool_name: 'Return', tool_args: '{}', is_final: true }
const native = (endpoint: string) => {
  const files = { ...getBamlFiles() }
  files['bedrock-eu.baml'] = files['bedrock-eu.baml'].replaceAll(
    'https://bedrock-runtime.eu-central-1.amazonaws.com',
    endpoint,
  )
  const runtime = BamlRuntime.fromFiles('baml_src', files, { ...process.env })
  return { runtime, ctx: new BamlCtxManager(runtime) }
}
const end = async (s: ReturnType<typeof createServer>) => {
  s.closeAllConnections()
  await new Promise<void>((r, j) => s.close((e) => (e ? j(e) : r())))
}

it.each([
  ['ControllerBedrockEu', ['eu.anthropic.claude-sonnet-5', 'eu.anthropic.claude-sonnet-4-6']],
  ['ActorBedrockEu', ['eu.anthropic.claude-sonnet-5', 'eu.anthropic.claude-sonnet-4-6']],
  ['PlannerBedrockEu', ['eu.anthropic.claude-sonnet-5', 'eu.anthropic.claude-sonnet-4-6']],
  [
    'RouterBedrockEu',
    ['eu.anthropic.claude-haiku-4-5-20251001-v1:0', 'eu.anthropic.claude-sonnet-5'],
  ],
  [
    'CriticBedrockEu',
    ['eu.anthropic.claude-haiku-4-5-20251001-v1:0', 'eu.anthropic.claude-sonnet-5'],
  ],
  [
    'SynthesizerBedrockEu',
    ['eu.anthropic.claude-sonnet-5', 'eu.anthropic.claude-haiku-4-5-20251001-v1:0'],
  ],
  ['DescribeBedrockEu', ['eu.anthropic.claude-haiku-4-5-20251001-v1:0']],
] as const)('native %s exhausts only its approved EU profile order', async (client, expected) => {
  const paths: string[] = []
  const s = createServer((req, res) => {
    paths.push(decodeURIComponent(req.url!))
    req.resume()
    res.writeHead(403, { 'content-type': 'application/json' })
    res.end('{"message":"synthetic refusal"}')
  })
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r))
  try {
    const { runtime, ctx } = native(`http://127.0.0.1:${(s.address() as AddressInfo).port}`)
    const c = new BamlAsyncClient(runtime, ctx)
    await expect(c.LoopController(...args, { client })).rejects.toThrow()
    expect(paths.filter((p, i) => i === 0 || p !== paths[i - 1])).toEqual(
      expected.map((p) => `/model/${p}/converse`),
    )
    expect(paths.length).toBeLessThanOrEqual(expected.length + 3)
  } finally {
    await end(s)
  }
})
it('actor adapter retains its native thinking chain rather than controller no-thinking', async () => {
  const bodies: Record<string, unknown>[] = []
  const s = createServer(async (req, res) => {
    let body = ''
    for await (const c of req) body += c
    bodies.push(JSON.parse(body))
    res.setHeader('content-type', 'application/json')
    res.end(
      JSON.stringify({
        output: { message: { role: 'assistant', content: [{ text: JSON.stringify(answer) }] } },
        stopReason: 'end_turn',
        usage: { inputTokens: 10, outputTokens: 20 },
      }),
    )
  })
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r))
  const oldRuntime = Reflect.get(generated, 'runtime'),
    oldCtx = Reflect.get(generated, 'ctxManager')
  try {
    const { runtime, ctx } = native(`http://127.0.0.1:${(s.address() as AddressInfo).port}`)
    Reflect.set(generated, 'runtime', runtime)
    Reflect.set(generated, 'ctxManager', ctx)
    await withRunFrame({ inference: { tier: 'anthropic' } }, () =>
      createActorControllerAdapter({})({
        userMessage: 'Contoso',
        intent: 'answer',
        availableTools: [],
        previousAttempts: [],
        attemptNumber: 1,
        maxAttempts: 3,
      }),
    )
    expect(bodies).toHaveLength(1)
    expect(bodies[0].additionalModelRequestFields).toEqual({})
  } finally {
    Reflect.set(generated, 'runtime', oldRuntime)
    Reflect.set(generated, 'ctxManager', oldCtx)
    await end(s)
  }
})
it('EU budgets use the same role clients and preserve output floors', async () => {
  await withRunFrame({ inference: { tier: 'anthropic' } }, async () => {
    for (const role of [
      'controller',
      'planner',
      'critic',
      'compactExecution',
      'router',
      'describe',
      'screen',
      'orgDraft',
    ] as const)
      expect(limitsFor(role).contextWindow).toBe(200000)
    expect(limitsFor('decide').contextWindow).toBe(32000)
    expect(limitsFor('describe').maxOutputTokens).toBe(16384)
  })
})
it('characterizes host-owned default registry merging with an allowed per-call client name', async () => {
  // Trusted host test instrumentation only. Production's sole writer adds only DevFakeInference.
  const s = createServer((req, res) => {
    req.resume()
    res.setHeader('content-type', 'application/json')
    res.end(
      JSON.stringify({
        id: 'synthetic',
        model: 'synthetic',
        object: 'chat.completion',
        created: 0,
        choices: [
          {
            index: 0,
            finish_reason: 'stop',
            message: { role: 'assistant', content: 'Contoso registry title' },
          },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }),
    )
  })
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r))
  const old = Reflect.get(generated, 'bamlOptions')
  try {
    const registry = new ClientRegistry()
    registry.addLlmClient('DescribeBedrockEu', 'openai-generic', {
      base_url: `http://127.0.0.1:${(s.address() as AddressInfo).port}/v1`,
      api_key: 'synthetic',
      model: 'synthetic',
    })
    Reflect.set(generated, 'bamlOptions', { clientRegistry: registry })
    const result = await withRunFrame({ inference: { tier: 'anthropic' } }, () =>
      b.GenerateConversationTitle('Contoso', { client: 'DescribeBedrockEu' }),
    )
    expect(result).toBe('Contoso registry title')
  } finally {
    Reflect.set(generated, 'bamlOptions', old)
    await end(s)
  }
})
it('EU mode cannot send a private-frame call on the public route (loopback witness)', async () => {
  let received = 0
  const s = createServer((req, res) => {
    received++
    req.resume()
    res.setHeader('content-type', 'application/json')
    res.end(
      JSON.stringify({
        id: 'synthetic',
        model: 'synthetic',
        object: 'chat.completion',
        created: 0,
        choices: [
          {
            index: 0,
            finish_reason: 'stop',
            message: { role: 'assistant', content: JSON.stringify(answer) },
          },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }),
    )
  })
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r))
  try {
    vi.stubEnv('LARGE_LLM_ROUTE', 'openrouter')
    vi.stubEnv('LARGE_LLM_MODEL', 'qwen/synthetic')
    vi.stubEnv('LARGE_LLM_BASE_URL', `http://127.0.0.1:${(s.address() as AddressInfo).port}/v1`)
    vi.stubEnv('LARGE_LLM_API_KEY', 'synthetic-or-key')
    let failure: unknown
    try {
      await withRunFrame({ inference: { tier: 'self_deployed' } }, () =>
        b.LoopController(...args, { ...clientOverrideFor('controller') }),
      )
    } catch (e) {
      failure = e
    }
    expect.soft(received).toBe(0)
    expect(failure).toBeInstanceOf(Error)
  } finally {
    await end(s)
  }
})

it('the real injection-screen adapter reaches the EU Haiku profile', async () => {
  const paths: string[] = []
  const s = createServer((req, res) => {
    paths.push(decodeURIComponent(req.url!))
    req.resume()
    res.setHeader('content-type', 'application/json')
    res.end(
      JSON.stringify({
        output: {
          message: {
            role: 'assistant',
            content: [
              {
                text: JSON.stringify({
                  injection_detected: false,
                  reason: 'synthetic clean',
                  spans: [],
                }),
              },
            ],
          },
        },
        stopReason: 'end_turn',
        usage: { inputTokens: 10, outputTokens: 20 },
      }),
    )
  })
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r))
  const oldRuntime = Reflect.get(generated, 'runtime'),
    oldCtx = Reflect.get(generated, 'ctxManager')
  try {
    const { runtime, ctx } = native(`http://127.0.0.1:${(s.address() as AddressInfo).port}`)
    Reflect.set(generated, 'runtime', runtime)
    Reflect.set(generated, 'ctxManager', ctx)
    await expect(
      withRunFrame({ inference: { tier: 'anthropic' } }, () =>
        createInjectionScreen()({
          tool: 'web_search',
          namespace: 'web',
          content: 'Contoso public news',
        }),
      ),
    ).resolves.toMatchObject({ injection_detected: false })
    expect(paths).toEqual(['/model/eu.anthropic.claude-haiku-4-5-20251001-v1:0/converse'])
  } finally {
    Reflect.set(generated, 'runtime', oldRuntime)
    Reflect.set(generated, 'ctxManager', oldCtx)
    await end(s)
  }
})
it('native provider failures omit dedicated credential material from the recorded error', async () => {
  const s = createServer((req, res) => {
    req.resume()
    res.writeHead(403, { 'content-type': 'application/json' })
    res.end('{"message":"synthetic provider authorization failure"}')
  })
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r))
  const oldRuntime = Reflect.get(generated, 'runtime'),
    oldCtx = Reflect.get(generated, 'ctxManager')
  try {
    const { runtime, ctx } = native(`http://127.0.0.1:${(s.address() as AddressInfo).port}`)
    Reflect.set(generated, 'runtime', runtime)
    Reflect.set(generated, 'ctxManager', ctx)
    let failure: unknown
    try {
      await withRunFrame({ inference: { tier: 'anthropic' } }, () =>
        createActorControllerAdapter({})({
          userMessage: 'Contoso',
          intent: 'answer',
          availableTools: [],
          previousAttempts: [],
          attemptNumber: 1,
          maxAttempts: 3,
        }),
      )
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
  } finally {
    Reflect.set(generated, 'runtime', oldRuntime)
    Reflect.set(generated, 'ctxManager', oldCtx)
    await end(s)
  }
})
