/** The optional EU transport. Configuration is checked at boot and before calls. */
import { assertServerOnImport } from '@hames-ai/harness-patterns/assert.server'
import { setLogLevel } from '@boundaryml/baml/logging'
import { inferenceEnv, largeOnOpenRouter } from './inference-env.server'

assertServerOnImport()

export const EU_SYSTEMONE_CLIENT = 'EuSystemOne'

export const BEDROCK_EU_CLIENT_BY_ROLE = {
  controller: 'ControllerBedrockEu',
  planner: 'PlannerBedrockEu',
  critic: 'CriticBedrockEu',
  compactExecution: 'SynthesizerBedrockEu',
  router: 'RouterBedrockEu',
  describe: 'DescribeBedrockEu',
  screen: 'DescribeBedrockEu',
  decide: EU_SYSTEMONE_CLIENT,
  orgDraft: 'ControllerBedrockEu',
} as const

/** Fixed models and Frankfurt source; neither a URL nor a profile is caller supplied.
 * Source-dependent destinations verified 2026-12-07 against the AWS model cards.
 * The deployment's IAM policy must also restrict destinations to the six EU regions.
 */
export function bedrockEuEnabled(): boolean {
  const transport = process.env.ANTHROPIC_TRANSPORT || 'direct'
  if (transport !== 'direct' && transport !== 'bedrock') {
    throw new Error('ANTHROPIC_TRANSPORT must be direct or bedrock.')
  }
  if (
    transport === 'direct' &&
    Object.keys(process.env).some(
      (key) => /^(ANTHROPIC_BEDROCK_|ANTHROPIC_EU_DECISIONS_)/.test(key) && process.env[key],
    )
  ) {
    throw new Error(
      'EU transport settings require ANTHROPIC_TRANSPORT=bedrock; refusing direct inference.',
    )
  }
  return transport === 'bedrock'
}

function required(name: string): string {
  const value = process.env[name]
  if (!value?.trim())
    throw new Error(`EU Anthropic transport requires ${name}; no request was made.`)
  return value
}

/** Private histories still use these endpoints in EU mode. A client name or
 * the `modal`/`local` wire format is no evidence of endpoint geography.
 * Remote endpoints need the operator's contractual EU confirmation; loopback
 * stays inside this deployment. Known public provider routes are never allowed.
 */
function assertEuPrivateEndpointsConfigured(): void {
  if (largeOnOpenRouter()) {
    throw new Error('EU transport refuses LARGE_LLM_ROUTE=openrouter; no request was made.')
  }
  for (const name of [
    'LARGE_LLM_BASE_URL', // includes screen and both reasoning variants
    'SMALL_LLM_BASE_URL', // describe
    'SMALL_LLM_DECISIONS_URL', // private systemone
    'EMBEDDINGS_LOCAL_URL', // memory and retriever
  ]) {
    const raw = inferenceEnv(name)
    if (!raw) continue // an unavailable private tier is separately refused by the host
    let url: URL
    try {
      url = new URL(raw)
    } catch {
      throw new Error(`EU transport requires a valid ${name}; no request was made.`)
    }
    const hostname = url.hostname.replace(/\.$/, '')
    const publicProvider = ['openrouter.ai', 'openai.com', 'anthropic.com', 'typesafe.ai'].some(
      (host) => hostname === host || hostname.endsWith(`.${host}`),
    )
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
    if (
      publicProvider ||
      !['http:', 'https:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    ) {
      throw new Error(`EU transport refuses an unverified ${name}; no request was made.`)
    }
    if (!loopback && process.env[`${name}_EU_CONFIRMED`] !== '1') {
      throw new Error(`EU transport requires ${name}_EU_CONFIRMED=1; no request was made.`)
    }
  }
}

export function assertAnthropicTransportConfigured(): void {
  if (!bedrockEuEnabled()) return
  // Native diagnostics bypass JS error handling. Disable native output for the
  // whole EU deployment, including concurrent private calls; never restore it
  // between requests. Application call records remain available after redaction.
  process.env.BAML_LOG = 'off' // generated calls pass this in their per-call environment
  setLogLevel('off')
  assertEuPrivateEndpointsConfigured()
  if (
    process.env.DANGER_ACCEPT_INVALID_CERTS === '1' ||
    process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0'
  ) {
    throw new Error('EU Anthropic transport requires TLS certificate verification.')
  }
  if (required('ANTHROPIC_BEDROCK_REGION') !== 'eu-central-1') {
    throw new Error('EU Anthropic transport requires the Frankfurt source region eu-central-1.')
  }
  required('ANTHROPIC_BEDROCK_ACCESS_KEY_ID')
  required('ANTHROPIC_BEDROCK_SECRET_ACCESS_KEY')
  if (
    required('ANTHROPIC_BEDROCK_ACCESS_KEY_ID').startsWith('ASIA') ||
    process.env.ANTHROPIC_BEDROCK_SESSION_TOKEN
  ) {
    required('ANTHROPIC_BEDROCK_SESSION_TOKEN')
  }
  // BAML resolves env references before checking optional AWS fields; empty means no token.
  process.env.ANTHROPIC_BEDROCK_SESSION_TOKEN ??= ''
  for (const key of [
    'ANTHROPIC_BEDROCK_ZDR_CONFIRMED',
    'ANTHROPIC_EU_DECISIONS_EU_CONFIRMED',
    'ANTHROPIC_EU_DECISIONS_ZDR_CONFIRMED',
  ]) {
    if (required(key) !== '1') throw new Error(`EU Anthropic transport requires ${key}=1.`)
  }
  required('ANTHROPIC_EU_DECISIONS_API_KEY')
  const raw = required('ANTHROPIC_EU_DECISIONS_URL')
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new Error('ANTHROPIC_EU_DECISIONS_URL must be an EU-confirmed HTTPS systemone endpoint.')
  }
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.port ||
    url.hostname.endsWith('.') ||
    url.pathname !== '/v1/systemone' ||
    url.hostname === 'api.typesafe.ai' ||
    url.hostname === 'openrouter.ai' ||
    url.hostname.endsWith('.openrouter.ai')
  ) {
    throw new Error(
      'ANTHROPIC_EU_DECISIONS_URL must be an EU-confirmed HTTPS systemone endpoint without redirects or public Jev routing.',
    )
  }
}

export function euDecisionsConfig(): { url: string; apiKey: string } {
  if (!bedrockEuEnabled()) throw new Error('EU decisions require the Bedrock EU transport.')
  assertAnthropicTransportConfigured()
  return {
    url: required('ANTHROPIC_EU_DECISIONS_URL'),
    apiKey: required('ANTHROPIC_EU_DECISIONS_API_KEY'),
  }
}

/** Copy error/data graphs at the EU output boundary, including non-enumerable
 * Error.message/stack/cause and BAML's structured diagnostic fields. Preserve
 * prototypes for parser-retry classification, without retaining a raw cause.
 * Direct deployments keep both object identity and their existing diagnostics.
 */
export function redactEuCredentials<T>(value: T): T {
  if (process.env.ANTHROPIC_TRANSPORT !== 'bedrock') return value
  const secrets = [
    'ANTHROPIC_BEDROCK_ACCESS_KEY_ID',
    'ANTHROPIC_BEDROCK_SECRET_ACCESS_KEY',
    'ANTHROPIC_BEDROCK_SESSION_TOKEN',
    'ANTHROPIC_EU_DECISIONS_API_KEY',
  ]
    .map((key) => process.env[key])
    .filter((v): v is string => !!v)
    .sort((a, b) => b.length - a.length)
  const seen = new WeakMap<object, object>()
  const copy = (item: unknown): unknown => {
    if (typeof item === 'string') {
      for (const secret of secrets) item = (item as string).split(secret).join('[redacted]')
      return item
    }
    if (!item || typeof item !== 'object') return item
    if (seen.has(item)) return seen.get(item)
    const result = Array.isArray(item) ? [] : Object.create(Object.getPrototypeOf(item))
    seen.set(item, result)
    for (const key of Reflect.ownKeys(item)) {
      const descriptor = Object.getOwnPropertyDescriptor(item, key)!
      if ('value' in descriptor) descriptor.value = copy(descriptor.value)
      Object.defineProperty(result, key, descriptor)
    }
    return result
  }
  return copy(value) as T
}
