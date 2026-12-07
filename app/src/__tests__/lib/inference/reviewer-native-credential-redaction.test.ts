// @vitest-environment node
import { inspect } from 'node:util'
import { createHash, createHmac } from 'node:crypto'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { BamlRuntime, BamlCtxManager } from '@boundaryml/baml'
import { BamlAsyncClient, b as generated } from '@hames-ai/harness-baml/baml_client/async_client'
import { getBamlFiles } from '@hames-ai/harness-baml/baml_client/inlinedbaml'
import { createActorControllerAdapter } from '@hames-ai/harness-baml/baml-adapters.server'
import { b as guarded } from '@hames-ai/harness-baml/guarded-client.server'
import { actorCritic } from '@hames-ai/harness-patterns/patterns/actorCritic.server'
import { createScope } from '@hames-ai/harness-patterns/context.server'
import { createEventView } from '@hames-ai/harness-patterns/patterns'
import { withRunFrame } from '@hames-ai/harness-patterns/run-frame.server'
import { configureInferencePolicy } from '@hames-ai/harness-baml/clients.server'
import '../../../lib/inference/config.server'
import { BEDROCK_EU_ENV } from '../../fixtures/bedrock-eu'

// The native provider is real; only the actor's unused MCP edge is stubbed.
vi.mock('@hames-ai/harness-patterns/mcp-client.server', () => ({
  listTools: async () => [],
  callTool: async () => {
    throw new Error('Unexpected tool dispatch in native contract')
  },
}))

beforeEach(() => {
  for (const [k, v] of Object.entries(BEDROCK_EU_ENV)) vi.stubEnv(k, v)
  vi.stubEnv('BAML_LOG', 'warn')
  vi.stubEnv('ANTHROPIC_BEDROCK_ACCESS_KEY_ID', 'ASIASYNTHETICEXAMPLE')
  vi.stubEnv('ANTHROPIC_BEDROCK_SESSION_TOKEN', 'synthetic-session-token')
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

it.each(['permanent', 'temporary'])(
  'cryptographically signs the native request with the dedicated %s secret',
  async (kind) => {
    vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'ambient-secret-must-not-be-used')
    if (kind === 'permanent') {
      vi.stubEnv('ANTHROPIC_BEDROCK_ACCESS_KEY_ID', 'AKIASYNTHETICEXAMPLE')
      vi.stubEnv('ANTHROPIC_BEDROCK_SESSION_TOKEN', '')
    }
    const exchanges: Array<{
      url: string
      headers: Record<string, string | string[] | undefined>
      body: string
    }> = []
    const s = createServer(async (req, res) => {
      let body = ''
      for await (const chunk of req) body += chunk
      exchanges.push({ url: req.url!, headers: req.headers, body })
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
    try {
      const { runtime, ctx } = native(`http://127.0.0.1:${(s.address() as AddressInfo).port}`)
      await new BamlAsyncClient(runtime, ctx).LoopController(...args, {
        client: 'ControllerBedrockEu',
      })
      expect(exchanges).toHaveLength(1)
      const req = exchanges[0]
      const auth = String(req.headers.authorization)
      const credential = auth.match(/Credential=([^,]+)/)![1]
      const signed = auth.match(/SignedHeaders=([^,]+)/)![1]
      const actual = auth.match(/Signature=([a-f0-9]+)/)![1]
      const [access, date, region, service, termination] = credential.split('/')
      expect(access).toBe(process.env.ANTHROPIC_BEDROCK_ACCESS_KEY_ID)
      expect([region, service, termination]).toEqual(['eu-central-1', 'bedrock', 'aws4_request'])
      expect(req.headers['x-amz-security-token'] ?? '').toBe(
        kind === 'temporary' ? 'synthetic-session-token' : '',
      )
      const hash = (value: string) => createHash('sha256').update(value).digest('hex')
      const hmac = (key: string | Buffer, value: string) =>
        createHmac('sha256', key).update(value).digest()
      const canonicalHeaders = signed
        .split(';')
        .map((name) => `${name}:${String(req.headers[name]).trim().replace(/\s+/g, ' ')}\n`)
        .join('')
      const canonical = ['POST', req.url, '', canonicalHeaders, signed, hash(req.body)].join('\n')
      const scope = [date, region, service, termination].join('/')
      const toSign = [
        'AWS4-HMAC-SHA256',
        String(req.headers['x-amz-date']),
        scope,
        hash(canonical),
      ].join('\n')
      const signature = (secret: string) =>
        hmac(
          hmac(hmac(hmac(hmac('AWS4' + secret, date), region), service), termination),
          toSign,
        ).toString('hex')
      expect(actual).toBe(signature(BEDROCK_EU_ENV.ANTHROPIC_BEDROCK_SECRET_ACCESS_KEY))
      expect(actual).not.toBe(signature('ambient-secret-must-not-be-used'))
    } finally {
      await end(s)
    }
  },
)

it('required: native provider failure never exposes dedicated credentials in errors or telemetry', async () => {
  for (const kind of ['ordinary', 'session-token']) {
    const s = createServer((req, res) => {
      req.resume()
      res.writeHead(403, { 'content-type': 'application/json' })
      const message =
        kind === 'session-token'
          ? `The Canonical Request for this request should have been\nPOST\n${req.url}\n\nx-amz-security-token:${req.headers['x-amz-security-token']}\n`
          : 'synthetic ordinary authorization failure'
      res.end(JSON.stringify({ __type: 'SignatureDoesNotMatch', message }))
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
      // Exercise the real loop's recorded error event, not only its input error.
      const loop = actorCritic(createActorControllerAdapter({}), vi.fn(), [], {
        patternId: 'native-failure',
        maxRetries: 1,
      })
      const result = await withRunFrame({ inference: { tier: 'anthropic' } }, () =>
        loop.fn(
          createScope('native-failure', { intent: 'answer' }),
          createEventView({
            sessionId: 'native-failure',
            createdAt: Date.now(),
            events: [],
            status: 'running',
            data: {},
            input: 'Contoso',
          }),
        ),
      )
      expect(result.events.filter((event) => event.type === 'error')).toHaveLength(1)
      // Direct guarded callers must also receive a sanitized native error.
      let guardedFailure: unknown
      try {
        await withRunFrame({ inference: { tier: 'anthropic' } }, () =>
          guarded.LoopController(...args, { client: 'ControllerBedrockEu' }),
        )
      } catch (error) {
        guardedFailure = error
      }
      expect(guardedFailure).toBeInstanceOf(Error)
      const errorText = inspect([failure, guardedFailure], { depth: null, showHidden: true }),
        telemetry = JSON.stringify({ failure, events: result.events })
      const contained = Object.fromEntries(
        [
          'ANTHROPIC_BEDROCK_ACCESS_KEY_ID',
          'ANTHROPIC_BEDROCK_SECRET_ACCESS_KEY',
          'ANTHROPIC_BEDROCK_SESSION_TOKEN',
        ].map((k) => [
          k,
          {
            error: errorText.includes(process.env[k]!),
            telemetry: telemetry.includes(process.env[k]!),
          },
        ]),
      )
      for (const v of Object.values(contained))
        expect.soft(v).toEqual({ error: false, telemetry: false })
    } finally {
      Reflect.set(generated, 'runtime', oldRuntime)
      Reflect.set(generated, 'ctxManager', oldCtx)
      await end(s)
    }
  }
})

it('redacts successful parsed outputs before they can become recorded events', async () => {
  const server = createServer((req, res) => {
    req.resume()
    const token = String(req.headers['x-amz-security-token'])
    res.setHeader('content-type', 'application/json')
    res.end(
      JSON.stringify({
        output: {
          message: {
            role: 'assistant',
            content: [
              {
                text: JSON.stringify({
                  reasoning: `${req.headers.authorization} ${token}`,
                  tool_name: 'Return',
                  tool_args: JSON.stringify({ response: token }),
                  is_final: true,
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
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const oldRuntime = Reflect.get(generated, 'runtime')
  const oldCtx = Reflect.get(generated, 'ctxManager')
  try {
    const { runtime, ctx } = native(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)
    Reflect.set(generated, 'runtime', runtime)
    Reflect.set(generated, 'ctxManager', ctx)
    const output = await withRunFrame({ inference: { tier: 'anthropic' } }, () =>
      guarded.LoopController(...args, { client: 'ControllerBedrockEu' }),
    )
    const loop = actorCritic(createActorControllerAdapter({}), vi.fn(), [], {
      patternId: 'native-success',
      maxRetries: 1,
    })
    const result = await withRunFrame({ inference: { tier: 'anthropic' } }, () =>
      loop.fn(
        createScope('native-success', { intent: 'answer' }),
        createEventView({
          sessionId: 'native-success',
          createdAt: Date.now(),
          events: [],
          status: 'running',
          data: {},
          input: 'Contoso',
        }),
      ),
    )
    expect(result.events.filter((event) => event.type === 'controller_action')).toHaveLength(1)
    for (const observed of [output, result.events]) {
      for (const name of [
        'ANTHROPIC_BEDROCK_ACCESS_KEY_ID',
        'ANTHROPIC_BEDROCK_SECRET_ACCESS_KEY',
        'ANTHROPIC_BEDROCK_SESSION_TOKEN',
      ]) {
        expect.soft(JSON.stringify(observed).includes(process.env[name]!)).toBe(false)
      }
    }
  } finally {
    Reflect.set(generated, 'runtime', oldRuntime)
    Reflect.set(generated, 'ctxManager', oldCtx)
    await end(server)
  }
})
