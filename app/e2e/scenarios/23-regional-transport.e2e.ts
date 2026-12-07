/** Layer 2: real actions, database and private turn under the optional transport.
 * Native Bedrock wire behavior is independently exercised in layer 1. */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { bootApp, newSessionId, settleSummaries, type AppHandles } from '../lib/app'
import { IS_HERMETIC, LARGE_LLM_MODEL, SMALL_MODEL } from '../lib/mode'

let app: AppHandles
beforeAll(async () => {
  app = await bootApp()
  await app.wipe()
})
afterEach(() => vi.unstubAllEnvs())
afterAll(async () => app.wipe())

describe.runIf(IS_HERMETIC)('optional regional transport rollout', () => {
  it('keeps an existing history private while allowing a new conversation to select Anthropic', async () => {
    const actions = await import('../../src/lib/harness-client/actions.server')
    const db = await import('../../src/lib/db/conversations.server')
    // A row that previously recorded Anthropic while private-only policy clamped it.
    await app.setTier('self_deployed')
    const history = newSessionId('regional-history')
    expect((await app.runTurn(history, 'Count the nodes in the graph')).response).toBeTruthy()
    await settleSummaries(app, history)
    await db.setConversationInferenceTier(history, app.userId, 'anthropic')
    const env = {
      ANTHROPIC_TRANSPORT: 'bedrock',
      ANTHROPIC_BEDROCK_REGION: 'eu-central-1',
      ANTHROPIC_BEDROCK_ACCESS_KEY_ID: 'AKIASYNTHETICEXAMPLE',
      ANTHROPIC_BEDROCK_SECRET_ACCESS_KEY: 'synthetic-secret',
      ANTHROPIC_BEDROCK_SESSION_TOKEN: '',
      ANTHROPIC_BEDROCK_ZDR_CONFIRMED: '1',
      ANTHROPIC_EU_DECISIONS_URL: 'https://decisions.contoso.example/v1/systemone',
      ANTHROPIC_EU_DECISIONS_API_KEY: 'synthetic-eu-key',
      ANTHROPIC_EU_DECISIONS_EU_CONFIRMED: '1',
      ANTHROPIC_EU_DECISIONS_ZDR_CONFIRMED: '1',
    }
    for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v)
    vi.stubEnv('INFERENCE_TIERS', '')
    const fresh = newSessionId('regional-new')
    expect((await actions.setConversationTier(fresh, 'anthropic')).tier).toBe('anthropic')
    expect((await actions.getConversationTier(fresh)).anthropicAvailable).not.toBe(false)
    expect(await actions.getConversationTier(history)).toMatchObject({
      tier: 'self_deployed',
      anthropicAvailable: false,
      anthropicUnavailableReason: expect.stringContaining('stay private'),
    })
    expect((await actions.listConversations()).find((r) => r.id === history)?.inferenceTier).toBe(
      'self_deployed',
    )
    await expect(actions.setConversationTier(history, 'anthropic')).rejects.toThrow(/stay private/)
    expect((await actions.getConversationTier(fresh)).tier).toBe('anthropic')
    app.fakeLlm.reset()
    expect((await app.runTurn(history, 'Summarise the answer')).response).toBeTruthy()
    await settleSummaries(app, history)
    const calls = app.fakeLlm.calls.filter((c) => c.fn !== null)
    expect(calls.length).toBeGreaterThan(0)
    for (const call of calls) expect([LARGE_LLM_MODEL, SMALL_MODEL]).toContain(call.model)
    const { graphFileIngestEnabled } = await import('../../src/lib/inference/tier-config.server')
    expect(graphFileIngestEnabled()).toBe(false)
  })
})
