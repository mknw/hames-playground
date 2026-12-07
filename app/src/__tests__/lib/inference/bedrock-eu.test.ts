// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { withRunFrame } from '@hames-ai/harness-patterns/run-frame.server'
import {
  assertAnthropicTransportConfigured,
  bedrockEuEnabled,
  BEDROCK_EU_CLIENT_BY_ROLE,
} from '@hames-ai/harness-baml/anthropic-transport.server'
import {
  assertBamlCallAllowed,
  clientOverrideFor,
  configureConsumerClients,
  resolveClientForRole,
  SELF_DEPLOYED_CLIENT_BY_ROLE,
  SWITCHED_FUNCTIONS_BY_ROLE,
  type BamlRole,
} from '@hames-ai/harness-baml/clients.server'
import { b } from '@hames-ai/harness-baml/guarded-client.server'
import { b as generated } from '@hames-ai/harness-baml/baml_client'
import {
  assertInferenceDeploymentConfigured,
  graphFileIngestEnabled,
} from '../../../lib/inference/tier-config.server'
import { BEDROCK_EU_ENV, EU_PRIVATE_ENDPOINT_CONFIRMATIONS } from '../../fixtures/bedrock-eu'

beforeEach(() => {
  for (const [k, v] of Object.entries({ ...BEDROCK_EU_ENV, ...EU_PRIVATE_ENDPOINT_CONFIRMATIONS }))
    vi.stubEnv(k, v)
  vi.stubEnv('INFERENCE_TIERS', '')
  vi.stubEnv('LARGE_LLM_BASE_URL', 'https://chat.contoso.example/v1')
  vi.stubEnv('LARGE_LLM_API_KEY', 'synthetic-private-key')
  vi.stubEnv('SMALL_LLM_BASE_URL', 'https://small.contoso.example/v1')
  vi.stubEnv('SMALL_LLM_DECISIONS_URL', 'https://small.contoso.example/v1/systemone')
  vi.stubEnv('SMALL_LLM_API_KEY', 'synthetic-small-key')
})
afterEach(() => {
  configureConsumerClients(undefined)
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})
const onEu = (fn: () => void) =>
  withRunFrame({ inference: { tier: 'anthropic' } }, async () => fn())
const roles = Object.keys(BEDROCK_EU_CLIENT_BY_ROLE) as BamlRole[]

describe('EU transport configuration', () => {
  it.each([
    ['DANGER_ACCEPT_INVALID_CERTS', '1'],
    ['NODE_TLS_REJECT_UNAUTHORIZED', '0'],
  ])('refuses disabled TLS verification through %s', (key, value) => {
    vi.stubEnv(key, value)
    expect(() => assertInferenceDeploymentConfigured()).toThrow(/TLS certificate verification/)
  })
  it('boots with the explicit route, without direct or legacy decision credentials', () => {
    vi.stubEnv('ANTHROPIC_API_KEY', '')
    vi.stubEnv('JEV_DECISIONS_URL', '')
    vi.stubEnv('JEV_DECISIONS_API_KEY', '')
    expect(() => assertInferenceDeploymentConfigured()).not.toThrow()
  })
  it.each(Object.keys(BEDROCK_EU_ENV).filter((k) => k !== 'ANTHROPIC_BEDROCK_SESSION_TOKEN'))(
    'refuses partial configuration: %s',
    (key) => {
      vi.stubEnv(key, '')
      expect(() => assertInferenceDeploymentConfigured()).toThrow()
    },
  )
  it.each(['global', 'eu-west-2', 'eu-central-2', 'us-east-1', 'eu-west-1'])(
    'refuses unverified source region %s',
    (region) => {
      vi.stubEnv('ANTHROPIC_BEDROCK_REGION', region)
      expect(() => assertAnthropicTransportConfigured()).toThrow(/Frankfurt/)
    },
  )
  it.each([
    'http://decisions.contoso.example/v1/systemone',
    'https://user:pass@decisions.contoso.example/v1/systemone',
    'https://decisions.contoso.example/v1/systemone?fallback=1',
    'https://decisions.contoso.example/v1/systemone#x',
    'https://decisions.contoso.example:8443/v1/systemone',
    'https://decisions.contoso.example./v1/systemone',
    'https://api.typesafe.ai/v1/systemone',
    'https://openrouter.ai/v1/systemone',
    'https://api.openrouter.ai/v1/systemone',
    'https://decisions.contoso.example/v1/chat/completions',
    'invalid',
  ])('refuses an unsafe or incompatible decision URL: %s', (url) => {
    vi.stubEnv('ANTHROPIC_EU_DECISIONS_URL', url)
    expect(() => assertInferenceDeploymentConfigured()).toThrow(/ANTHROPIC_EU_DECISIONS_URL/)
  })
  it.each([
    'ANTHROPIC_BEDROCK_ZDR_CONFIRMED',
    'ANTHROPIC_EU_DECISIONS_EU_CONFIRMED',
    'ANTHROPIC_EU_DECISIONS_ZDR_CONFIRMED',
  ])('requires an affirmative account confirmation: %s', (key) => {
    vi.stubEnv(key, 'true')
    expect(() => assertInferenceDeploymentConfigured()).toThrow(/=1/)
  })
  it('requires a session token for temporary AWS credentials', () => {
    vi.stubEnv('ANTHROPIC_BEDROCK_ACCESS_KEY_ID', 'ASIASYNTHETICEXAMPLE')
    expect(() => assertInferenceDeploymentConfigured()).toThrow(/SESSION_TOKEN/)
    vi.stubEnv('ANTHROPIC_BEDROCK_SESSION_TOKEN', 'synthetic-session')
    expect(() => assertInferenceDeploymentConfigured()).not.toThrow()
  })
  it('rejects unknown transports and staged EU config with direct routing', () => {
    vi.stubEnv('ANTHROPIC_TRANSPORT', 'vertex')
    expect(() => bedrockEuEnabled()).toThrow(/direct or bedrock/)
    vi.stubEnv('ANTHROPIC_TRANSPORT', 'direct')
    expect(() => bedrockEuEnabled()).toThrow(/refusing direct/)
  })
  it('keeps graph file ingestion unavailable, even with private-only policy', () => {
    vi.stubEnv('INFERENCE_TIERS', 'self_deployed')
    expect(graphFileIngestEnabled()).toBe(false)
  })
})

describe('the role seam and generated boundary', () => {
  it.each(roles)('routes %s on EU, private and direct tiers', async (role) => {
    await onEu(() => {
      expect(resolveClientForRole(role)).toBe(BEDROCK_EU_CLIENT_BY_ROLE[role])
      expect(clientOverrideFor(role)).toEqual({ client: BEDROCK_EU_CLIENT_BY_ROLE[role] })
      for (const fn of SWITCHED_FUNCTIONS_BY_ROLE[role] ?? []) {
        expect(() => assertBamlCallAllowed(fn, clientOverrideFor(role))).not.toThrow()
      }
    })
    await withRunFrame({ inference: { tier: 'self_deployed' } }, async () => {
      expect(resolveClientForRole(role)).toBe(SELF_DEPLOYED_CLIENT_BY_ROLE[role])
    })
    for (const key of Object.keys(BEDROCK_EU_ENV)) vi.stubEnv(key, '')
    await onEu(() => expect(clientOverrideFor(role)).toBeUndefined())
  })
  it('preserves the actor thinking chain separately from the controller', () =>
    onEu(() => {
      expect(clientOverrideFor('controller', 'actor')).toEqual({ client: 'ActorBedrockEu' })
      expect(clientOverrideFor('controller')).toEqual({ client: 'ControllerBedrockEu' })
    }))
  it.each([
    undefined,
    { client: 'ControllerAnthropic' },
    { client: 'ControllerBedrockEu', env: {} },
    { client: 'ControllerBedrockEu', clientRegistry: {} },
  ])('refuses missing/public/replaceable options %j', (options) =>
    onEu(() => {
      expect(() => assertBamlCallAllowed('LoopController', options)).toThrow(/before any request/)
    }),
  )
  it('refuses consumer and per-run public overrides, including budget resolution', async () => {
    await onEu(() => {
      configureConsumerClients(() => ({ client: 'ControllerAnthropic' }))
      expect(() => clientOverrideFor('controller')).toThrow(/before any request/)
      expect(() => resolveClientForRole('controller')).toThrow(/before any request/)
      configureConsumerClients(undefined)
    })
    await withRunFrame(
      {
        inference: { tier: 'anthropic', clientOverride: () => ({ client: 'ControllerAnthropic' }) },
      },
      async () => {
        expect(() => clientOverrideFor('controller')).toThrow(/before any request/)
        expect(() => resolveClientForRole('controller')).toThrow(/before any request/)
      },
    )
  })
  it('refuses missing/shifted generated options and unguarded sub-surfaces before invocation', () =>
    onEu(() => {
      const invoke = vi.spyOn(generated, 'GenerateConversationTitle')
      // Keep the generated positional arity intact: a mock implementation has arity zero.
      expect(() => b.GenerateConversationTitle('Contoso')).toThrow(/before any request/)
      expect(invoke).not.toHaveBeenCalled()
      expect(() => b.stream).toThrow(/unguarded/)
      expect(() => b.request).toThrow(/unguarded/)
      expect(() =>
        b.GenerateConversationTitle('Contoso', { client: 'DescribeAnthropic' }),
      ).toThrow()
      expect(invoke).not.toHaveBeenCalled()
    }))
  it('does not let a private frame omit its override when EU transport is enabled', async () => {
    await withRunFrame({ inference: { tier: 'self_deployed' } }, async () => {
      expect(() => assertBamlCallAllowed('GenerateConversationTitle', undefined)).toThrow()
      expect(() =>
        assertBamlCallAllowed('GenerateConversationTitle', { client: 'SmallQwen' }),
      ).not.toThrow()
    })
  })
  it('refuses an EU options bag shifted into a generated positional argument', () =>
    onEu(async () => {
      const arity = generated.LoopController.length
      const invoke = vi
        .spyOn(generated, 'LoopController')
        .mockResolvedValue({ reasoning: 'synthetic', tool_name: 'Return', tool_args: '{}' })
      expect(invoke.length).toBe(arity)
      expect(() =>
        Reflect.apply(b.LoopController, b, [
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
          { client: 'ControllerBedrockEu' },
        ]),
      ).toThrow(/before any request/)
      expect(invoke).not.toHaveBeenCalled()
      await b.LoopController(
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
        { client: 'ControllerBedrockEu' },
      )
      expect(invoke).toHaveBeenCalledOnce()
    }))
  it('rechecks configuration before each call', () =>
    onEu(() => {
      vi.stubEnv('ANTHROPIC_EU_DECISIONS_EU_CONFIRMED', '')
      expect(() => clientOverrideFor('describe')).toThrow(/EU_CONFIRMED/)
    }))
})
