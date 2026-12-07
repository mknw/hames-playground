// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { parse } from 'yaml'
import { withRunFrame } from '@hames-ai/harness-patterns/run-frame.server'
import {
  assertBamlCallAllowed,
  clientOverrideFor,
  limitsFor,
  resolveClientForRole,
  selfDeployedNonThinkingClientFor,
  SELF_DEPLOYED_CLIENT_BY_ROLE,
  type BamlRole,
} from '@hames-ai/harness-baml/clients.server'
import { assertInferenceDeploymentConfigured } from '../../../lib/inference/tier-config.server'
import { memoryEmbeddingConfig } from '../../../lib/memory/embedder.server'
import { BEDROCK_EU_ENV, EU_PRIVATE_ENDPOINT_CONFIRMATIONS } from '../../fixtures/bedrock-eu'

const endpoints = {
  LARGE_LLM_BASE_URL: 'https://chat.contoso.example/v1',
  SMALL_LLM_BASE_URL: 'https://small.contoso.example/v1',
  SMALL_LLM_DECISIONS_URL: 'https://small.contoso.example/v1/systemone',
  EMBEDDINGS_LOCAL_URL: 'https://embeddings.contoso.example/v1',
}
const roles = Object.keys(SELF_DEPLOYED_CLIENT_BY_ROLE) as BamlRole[]
beforeEach(() => {
  for (const [k, v] of Object.entries({
    ...BEDROCK_EU_ENV,
    ...EU_PRIVATE_ENDPOINT_CONFIRMATIONS,
    ...endpoints,
  }))
    vi.stubEnv(k, v)
  vi.stubEnv('LARGE_LLM_ROUTE', 'modal')
})
afterEach(() => vi.unstubAllEnvs())

it.each(['', 'controller,router,screen'])(
  'refuses the public route for every role and retry with reasoning roles %j',
  async (reasoning) => {
    vi.stubEnv('LARGE_LLM_ROUTE', 'openrouter')
    vi.stubEnv('PRIVATE_REASONING_ROLES', reasoning)
    await withRunFrame({ inference: { tier: 'self_deployed' } }, async () => {
      for (const role of roles) {
        expect(() => clientOverrideFor(role)).toThrow(/EU.*openrouter/)
        expect(() => resolveClientForRole(role)).toThrow(/EU.*openrouter/)
        expect(() => selfDeployedNonThinkingClientFor(role)).toThrow(/EU.*openrouter/)
      }
      for (const client of ['LargeQwenOR', 'LargeQwenThinkOR', 'SmallQwen', 'PrivateSystemOne']) {
        expect(() => assertBamlCallAllowed('LoopController', { client })).toThrow(/EU.*openrouter/)
      }
    })
  },
)

it.each(Object.keys(endpoints))(
  'EU mode refuses unconfirmed %s at boot, routing, budgeting and the call boundary',
  async (endpoint) => {
    vi.stubEnv(`${endpoint}_EU_CONFIRMED`, '')
    expect(() => assertInferenceDeploymentConfigured()).toThrow(/EU_CONFIRMED/)
    expect(() => memoryEmbeddingConfig()).toThrow(/EU_CONFIRMED/)
    for (const tier of ['anthropic', 'self_deployed'] as const) {
      await withRunFrame({ inference: { tier } }, async () => {
        for (const role of roles) {
          expect(() => clientOverrideFor(role)).toThrow(/EU_CONFIRMED/)
          expect(() => resolveClientForRole(role)).toThrow(/EU_CONFIRMED/)
          expect(() => limitsFor(role)).toThrow(/EU_CONFIRMED/)
          expect(() => selfDeployedNonThinkingClientFor(role)).toThrow(/EU_CONFIRMED/)
        }
        expect(() => assertBamlCallAllowed('LoopController', { client: 'LargeQwen' })).toThrow(
          /EU_CONFIRMED/,
        )
      })
    }
  },
)

it.each(Object.keys(endpoints))('EU mode validates the configured %s endpoint', (endpoint) => {
  for (const value of [
    'invalid',
    'ftp://chat.contoso.example/v1',
    'https://user:pass@chat.contoso.example/v1',
    'https://chat.contoso.example/v1?redirect=1',
    'https://chat.contoso.example/v1#fragment',
    'https://localhost.contoso.example/v1',
    'https://openrouter.ai/api/v1',
    'https://api.openrouter.ai./v1',
    'https://api.openai.com/v1',
    'https://api.anthropic.com/v1',
    'https://api.typesafe.ai/v1/systemone',
  ]) {
    vi.stubEnv(endpoint, value)
    if (value.includes('localhost.contoso')) vi.stubEnv(`${endpoint}_EU_CONFIRMED`, '')
    expect(() => assertInferenceDeploymentConfigured(), value).toThrow(/EU/)
    vi.stubEnv(`${endpoint}_EU_CONFIRMED`, '1')
  }
})

it('preserves the shipped Compose embedder route with explicit EU confirmation', () => {
  const compose = parse(
    readFileSync(new URL('../../../../../docker-compose.yaml', import.meta.url), 'utf8'),
  ) as { services: { app: { environment: string[] } } }
  const entry = compose.services.app.environment.find((v) => v.startsWith('EMBEDDINGS_LOCAL_URL='))
  expect(entry).toBe('EMBEDDINGS_LOCAL_URL=http://embedder:8090/v1')
  vi.stubEnv('EMBEDDINGS_LOCAL_URL', entry!.slice('EMBEDDINGS_LOCAL_URL='.length))
  expect(() => assertInferenceDeploymentConfigured()).not.toThrow()
  expect(memoryEmbeddingConfig().baseUrl).toBe('http://embedder:8090/v1')
  vi.stubEnv('EMBEDDINGS_LOCAL_URL_EU_CONFIRMED', '')
  expect(() => assertInferenceDeploymentConfigured()).toThrow(/EU_CONFIRMED/)
  expect(() => memoryEmbeddingConfig()).toThrow(/EU_CONFIRMED/)
})

it('permits confirmed private endpoints and literal loopback without confirmation', () => {
  expect(() => assertInferenceDeploymentConfigured()).not.toThrow()
  for (const endpoint of Object.keys(endpoints)) {
    for (const host of ['127.0.0.1', 'localhost', '[::1]']) {
      vi.stubEnv(endpoint, `http://${host}:8095/v1`)
      vi.stubEnv(`${endpoint}_EU_CONFIRMED`, '')
      expect(() => assertInferenceDeploymentConfigured()).not.toThrow()
    }
  }
})

it.each(['', 'true', '0'])('requires the exact affirmative confirmation %j', (value) => {
  vi.stubEnv('SMALL_LLM_BASE_URL_EU_CONFIRMED', value)
  expect(() => assertInferenceDeploymentConfigured()).toThrow(/EU_CONFIRMED=1/)
})

it('validates a legacy large endpoint with the same EU confirmation requirement', () => {
  vi.stubEnv('LARGE_LLM_BASE_URL', undefined)
  vi.stubEnv('LARGE_LLM_API_KEY', undefined)
  vi.stubEnv('VERDA_INFERENCE_ENDPOINT', endpoints.LARGE_LLM_BASE_URL)
  vi.stubEnv('VERDA_INFERENCE_API_KEY', 'synthetic')
  vi.stubEnv('LARGE_LLM_BASE_URL_EU_CONFIRMED', '')
  expect(() => assertInferenceDeploymentConfigured()).toThrow(/EU_CONFIRMED/)
})
