// @vitest-environment node
/** Layer 1 native-provider contract: real pinned BAML, synthetic AWS credentials,
 * a loopback AWS-shaped server. No fetch/BAML mocks and no cloud requests. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { BamlRuntime, BamlCtxManager } from '@boundaryml/baml'
import { BamlAsyncClient } from '@hames-ai/harness-baml/baml_client/async_client'
import { getBamlFiles } from '@hames-ai/harness-baml/baml_client/inlinedbaml'
import { BEDROCK_EU_ENV } from '../../fixtures/bedrock-eu'

beforeEach(() => {
  for (const [k, v] of Object.entries(BEDROCK_EU_ENV)) vi.stubEnv(k, v)
  vi.stubEnv('BAML_LOG', 'off')
  // Deliberately conflicting ambient AWS settings must not override explicit config.
  vi.stubEnv('AWS_REGION', 'us-east-1')
  vi.stubEnv('AWS_ACCESS_KEY_ID', 'ambient-key-must-not-be-used')
  vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'ambient-secret-must-not-be-used')
  vi.stubEnv('AWS_SESSION_TOKEN', 'ambient-token-must-not-be-used')
})
afterEach(() => vi.unstubAllEnvs())

function nativeClient(endpoint?: string) {
  const files = { ...getBamlFiles() }
  if (endpoint) {
    // Test-only substitution in memory. Production has no endpoint/profile knob.
    files['bedrock-eu.baml'] = files['bedrock-eu.baml'].replace(
      /https:\/\/bedrock-runtime\.eu-central-1\.amazonaws\.com/g,
      endpoint,
    )
  }
  const runtime = BamlRuntime.fromFiles('baml_src', files, { ...process.env })
  return new BamlAsyncClient(runtime, new BamlCtxManager(runtime))
}
const controllerArgs = [
  'Contoso request',
  'answer the request',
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

describe('Bedrock Converse wire contract', () => {
  it('preserves thinking options and prompt cache points on the native wire', async () => {
    const source = getBamlFiles()['bedrock-eu.baml']
    expect(
      source.match(/endpoint_url "https:\/\/bedrock-runtime\.eu-central-1\.amazonaws\.com"/g),
    ).toHaveLength(5)
    const bodies: Array<Record<string, unknown>> = []
    const server = createServer(async (req, res) => {
      const chunks = []
      for await (const c of req) chunks.push(c)
      bodies.push(JSON.parse(Buffer.concat(chunks).toString()))
      res.setHeader('content-type', 'application/json')
      res.end(
        JSON.stringify({
          output: {
            message: {
              role: 'assistant',
              content: [
                {
                  text: JSON.stringify({
                    reasoning: 'done',
                    tool_name: 'Return',
                    tool_args: '{}',
                    is_final: true,
                  }),
                },
              ],
            },
          },
          stopReason: 'end_turn',
          usage: { inputTokens: 15, outputTokens: 20 },
        }),
      )
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const b = nativeClient(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)
      await b.LoopController(...controllerArgs, { client: 'ControllerBedrockEu' })
      await b.LoopController(...controllerArgs, { client: 'ActorBedrockEu' })
      expect(bodies).toHaveLength(2)
      expect(bodies[0].inferenceConfig).toEqual({ maxTokens: 32768 })
      expect(bodies[0].additionalModelRequestFields).toEqual({ thinking: { type: 'disabled' } })
      expect(JSON.stringify(bodies[0])).toContain('"cachePoint":{"type":"default"}')
      expect(bodies[1].additionalModelRequestFields).toEqual({})
    } finally {
      server.closeAllConnections()
      await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())))
    }
  })

  it.each(['permanent', 'temporary'])(
    'signs and parses a native Converse call with the dedicated %s credential',
    async (kind) => {
      if (kind === 'temporary') {
        vi.stubEnv('ANTHROPIC_BEDROCK_ACCESS_KEY_ID', 'ASIASYNTHETICEXAMPLE')
        vi.stubEnv('ANTHROPIC_BEDROCK_SESSION_TOKEN', 'synthetic-session-token')
      }
      const received: Array<{
        url: string
        auth: string
        token: string
        body: Record<string, unknown>
      }> = []
      const server = createServer(async (req, res) => {
        const chunks = []
        for await (const c of req) chunks.push(c)
        received.push({
          url: req.url!,
          auth: req.headers.authorization ?? '',
          token: String(req.headers['x-amz-security-token'] ?? ''),
          body: JSON.parse(Buffer.concat(chunks).toString()),
        })
        res.setHeader('content-type', 'application/json')
        res.end(
          JSON.stringify({
            output: { message: { role: 'assistant', content: [{ text: 'Contoso title' }] } },
            stopReason: 'end_turn',
            usage: {
              inputTokens: 15,
              outputTokens: 3,
              cacheReadInputTokens: 10,
              cacheWriteInputTokens: 2,
            },
            metrics: { latencyMs: 1 },
          }),
        )
      })
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
      try {
        const b = nativeClient(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)
        expect(await b.GenerateConversationTitle('Contoso', { client: 'DescribeBedrockEu' })).toBe(
          'Contoso title',
        )
        expect(received).toHaveLength(1)
        expect(decodeURIComponent(received[0].url)).toBe(
          '/model/eu.anthropic.claude-haiku-4-5-20251001-v1:0/converse',
        )
        expect(received[0].auth).toContain(
          `Credential=${process.env.ANTHROPIC_BEDROCK_ACCESS_KEY_ID}/`,
        )
        expect(received[0].token).toBe(kind === 'temporary' ? 'synthetic-session-token' : '')
        expect(received[0].auth).toContain('/eu-central-1/bedrock/aws4_request')
        expect(received[0].body.inferenceConfig).toEqual({ maxTokens: 16384 })
      } finally {
        server.closeAllConnections()
        await new Promise<void>((resolve, reject) =>
          server.close((e) => (e ? reject(e) : resolve())),
        )
      }
    },
  )

  it('exhausts only the two EU Sonnet profiles on provider failure', async () => {
    const paths: string[] = []
    const server = createServer((req, res) => {
      paths.push(decodeURIComponent(req.url!))
      req.resume()
      res.writeHead(403, { 'content-type': 'application/json' })
      res.end('{"message":"synthetic provider failure"}')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const b = nativeClient(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)
      await expect(
        b.LoopController(...controllerArgs, { client: 'ControllerBedrockEu' }),
      ).rejects.toThrow()
      expect(paths).toEqual([
        '/model/eu.anthropic.claude-sonnet-5/converse',
        '/model/eu.anthropic.claude-sonnet-4-6/converse',
      ])
    } finally {
      server.closeAllConnections()
      await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())))
    }
  })

  // Known native-runtime limitation: https://github.com/BoundaryML/baml/issues/5300.
  // The accepted boundary is TLS to AWS plus its EU contract/profile boundary.
  // Enable this desired assertion when upgrading to a runtime that refuses redirects.
  it.skip('upgrade probe: does not deliver a prompt to an unconfigured redirect receiver', async () => {
    let delivered = 0
    const receiver = createServer(async (req, res) => {
      let body = ''
      for await (const c of req) body += c
      if (body.includes('Contoso redirect probe')) delivered++
      res.setHeader('content-type', 'application/json')
      res.end(
        JSON.stringify({
          output: { message: { role: 'assistant', content: [{ text: 'Contoso title' }] } },
          stopReason: 'end_turn',
          usage: { inputTokens: 1, outputTokens: 1 },
        }),
      )
    })
    await new Promise<void>((resolve) => receiver.listen(0, '127.0.0.1', resolve))
    const origin = createServer((req, res) => {
      req.resume()
      res.writeHead(307, {
        location: `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/unconfigured-receiver`,
      })
      res.end()
    })
    await new Promise<void>((resolve) => origin.listen(0, '127.0.0.1', resolve))
    try {
      const b = nativeClient(`http://127.0.0.1:${(origin.address() as AddressInfo).port}`)
      await b.GenerateConversationTitle('Contoso redirect probe', { client: 'DescribeBedrockEu' })
      expect(delivered).toBe(0)
    } finally {
      for (const server of [origin, receiver]) {
        server.closeAllConnections()
        await new Promise<void>((resolve, reject) =>
          server.close((e) => (e ? reject(e) : resolve())),
        )
      }
    }
  })
})
