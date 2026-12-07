/** The optional EU transport. Configuration is checked at boot and before calls. */
import { assertServerOnImport } from '@hames-ai/harness-patterns/assert.server'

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

export function assertAnthropicTransportConfigured(): void {
  if (!bedrockEuEnabled()) return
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
