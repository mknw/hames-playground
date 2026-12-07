// @vitest-environment node
import { inspect } from 'node:util'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { BamlValidationError } from '@boundaryml/baml'
import { getLogLevel, setLogLevel } from '@boundaryml/baml/logging'
import {
  redactEuCredentials,
  assertAnthropicTransportConfigured,
} from '@hames-ai/harness-baml/anthropic-transport.server'
import {
  wrapAsLLMCallError,
  extractFailureLLMCallData,
  extractLLMCallData,
  LLMCallError,
} from '@hames-ai/harness-baml/baml-adapters.server'
import type { Collector } from '@boundaryml/baml'
import { BEDROCK_EU_ENV } from '../../fixtures/bedrock-eu'

const secrets = ['ASIASYNTHETICEXAMPLE', 'synthetic-bedrock-secret', 'synthetic-session-token']
let level: string
beforeEach(() => {
  level = getLogLevel()
  vi.stubEnv('BAML_LOG', 'warn')
  for (const [k, v] of Object.entries(BEDROCK_EU_ENV)) vi.stubEnv(k, v)
  vi.stubEnv('ANTHROPIC_BEDROCK_ACCESS_KEY_ID', secrets[0])
  vi.stubEnv('ANTHROPIC_BEDROCK_SESSION_TOKEN', secrets[2])
})
afterEach(() => {
  vi.unstubAllEnvs()
  setLogLevel(level)
})
const clean = (value: unknown) => {
  const text = inspect(value, { depth: null, showHidden: true }) + JSON.stringify(value)
  for (const secret of secrets) expect(text.includes(secret)).toBe(false)
}

it('copies non-enumerable nested causes, stacks, parser fields and frozen data without changing retry classification', () => {
  const text = secrets.join(' ')
  const cause = Object.freeze(new Error(text))
  const raw = new BamlValidationError(text, text, text, text)
  Object.defineProperty(raw, 'cause', { value: cause })
  const wrapped = wrapAsLLMCallError(
    raw,
    'ActorController',
    { detail: text },
    Date.now(),
    undefined,
  )
  expect(wrapped.recoverable).toBe(true)
  expect(wrapped.cause).toBeInstanceOf(BamlValidationError)
  expect(wrapped.cause).not.toBe(raw)
  clean(wrapped)
  clean(wrapAsLLMCallError(wrapped, 'ActorController', {}, Date.now(), undefined))
  expect(raw.message).toBe(text)
  const cycle: { detail: string; cause?: unknown } = { detail: text }
  cycle.cause = cycle
  const redacted = redactEuCredentials(cycle)
  expect(redacted.cause).toBe(redacted)
  expect(redacted.detail).toBe('[redacted] [redacted] [redacted]')
})

it('redacts selected collector response, input, parsed output and variables before recording success or failure', () => {
  const text = secrets.join(' ')
  const collector = {
    last: {
      calls: [
        {
          selected: true,
          clientName: 'BedrockEuHaiku45',
          provider: 'aws-bedrock',
          httpRequest: { body: text },
        },
      ],
      rawLlmResponse: text,
    },
  } as unknown as Collector
  clean(extractFailureLLMCallData(collector, 'ActorController', { text }, Date.now()))
  clean(extractLLMCallData(collector, 'ActorController', { text }, Date.now(), { text }))
})

it('disables native logs in EU configuration and leaves direct configuration and errors untouched', () => {
  setLogLevel('warn')
  assertAnthropicTransportConfigured()
  expect(getLogLevel()).toBe('OFF')
  for (const key of Object.keys(BEDROCK_EU_ENV)) vi.stubEnv(key, '')
  vi.stubEnv('ANTHROPIC_TRANSPORT', 'direct')
  setLogLevel('warn')
  assertAnthropicTransportConfigured()
  expect(getLogLevel()).toBe('WARN')
  const raw = new Error(secrets[2])
  expect(redactEuCredentials(raw)).toBe(raw)
  const wrapped = new LLMCallError(
    secrets[2],
    { functionName: 'ActorController', variables: {}, durationMs: 0, hitOutputCap: false },
    raw,
  )
  expect(wrapAsLLMCallError(wrapped, 'ActorController', {}, Date.now(), undefined)).toBe(wrapped)
})
