/** Synthetic credentials and a reserved example host; never a live provider. */
export const BEDROCK_EU_ENV = {
  ANTHROPIC_TRANSPORT: 'bedrock',
  ANTHROPIC_BEDROCK_REGION: 'eu-central-1',
  ANTHROPIC_BEDROCK_ACCESS_KEY_ID: 'AKIASYNTHETICEXAMPLE',
  ANTHROPIC_BEDROCK_SECRET_ACCESS_KEY: 'synthetic-bedrock-secret',
  ANTHROPIC_BEDROCK_SESSION_TOKEN: '',
  ANTHROPIC_BEDROCK_ZDR_CONFIRMED: '1',
  ANTHROPIC_EU_DECISIONS_URL: 'https://decisions.contoso.example/v1/systemone',
  ANTHROPIC_EU_DECISIONS_API_KEY: 'synthetic-eu-decision-key',
  ANTHROPIC_EU_DECISIONS_EU_CONFIRMED: '1',
  ANTHROPIC_EU_DECISIONS_ZDR_CONFIRMED: '1',
} as const

/** Confirmation records for synthetic remote private endpoints, when configured. */
export const EU_PRIVATE_ENDPOINT_CONFIRMATIONS = {
  LARGE_LLM_BASE_URL_EU_CONFIRMED: '1',
  SMALL_LLM_BASE_URL_EU_CONFIRMED: '1',
  SMALL_LLM_DECISIONS_URL_EU_CONFIRMED: '1',
  EMBEDDINGS_LOCAL_URL_EU_CONFIRMED: '1',
} as const
