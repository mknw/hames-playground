// @vitest-environment node
/** Layer 1 review evidence for #1072: optional identity I/O must release turns.
 * This intentionally fails at ec71fc3e. Author chooses the production deadline;
 * sixty seconds is a generous regression ceiling, not a requested wait duration.
 */
import { afterEach, expect, it, vi } from 'vitest'
import { createOrganisationCache, readOrganisation } from '../../lib/organisation.server'
import type { UserRecord } from '../../lib/auth/users.server'
import { harness } from '@hames-ai/harness-patterns/harness.server'
import { decisionLoop } from '@hames-ai/harness-patterns/patterns/decisionLoop.server'
import { simpleLoop } from '@hames-ai/harness-patterns/patterns/simpleLoop.server'
import { withRunFrame } from '@hames-ai/harness-patterns/run-frame.server'
import type { DecideFn } from '@hames-ai/harness-patterns/types'

vi.mock('@hames-ai/harness-patterns/assert.server', () => ({ assertServerOnImport: vi.fn() }))
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

it.each([
  [
    'reader@lumen-orchard.example.org',
    { abbreviations: [], domains: ['lumen-orchard.example.org'] },
  ],
  ['invalid-email', null],
])(
  'settles a stalled optional directory read for %s and caches the fallback',
  async (email, expected) => {
    vi.useFakeTimers()
    const graph = vi.fn(() => new Promise<never>(() => {}))
    const user = vi.fn().mockResolvedValue({ email, tenantId: 'synthetic-tenant' } as UserRecord)
    const read = vi.fn((userId: string) => readOrganisation(userId, { user, graph, env: {} }))
    const cache = createOrganisationCache(read)
    const outcome: { settled: boolean; identity?: unknown } = { settled: false }
    const first = cache('synthetic-session', 'synthetic-owner')
    void first.then((identity) => Object.assign(outcome, { settled: true, identity }))
    await vi.advanceTimersByTimeAsync(60_000)
    expect(graph).toHaveBeenCalledOnce()
    expect(outcome).toEqual({ settled: true, identity: expected })
    expect(cache('synthetic-session', 'synthetic-owner')).toBe(first)
    expect(read).toHaveBeenCalledOnce()
  },
)

it('cancels directory work when its optional read deadline expires', async () => {
  vi.useFakeTimers()
  let aborted = false
  const graph = vi.fn(
    (
      _userId: string,
      _path: string,
      init: { scopes?: readonly string[]; signal?: AbortSignal } = {},
    ) =>
      new Promise<never>((_resolve, reject) => {
        const onAbort = () => {
          aborted = true
          reject(new Error('synthetic directory read aborted'))
        }
        if (init.signal?.aborted) onAbort()
        else init.signal?.addEventListener('abort', onAbort, { once: true })
      }),
  )
  const user = vi.fn().mockResolvedValue({
    email: 'reader@lumen-orchard.example.org',
    tenantId: 'synthetic-tenant',
  } as UserRecord)
  const pending = readOrganisation('synthetic-owner', { user, graph, env: {} })
  void pending.catch(() => {})
  await vi.advanceTimersByTimeAsync(60_000)
  expect(graph).toHaveBeenCalledOnce()
  expect(aborted).toBe(true)
})

it('preserves partial deployment identity when the directory stalls', async () => {
  vi.useFakeTimers()
  const pending = readOrganisation('synthetic-owner', {
    user: vi.fn().mockResolvedValue({ email: 'reader@example.org', tenantId: 'synthetic-tenant' }),
    graph: vi.fn(() => new Promise<never>(() => {})),
    env: { ORGANISATION_NAME: 'Amber Garden Guild' },
  })
  await vi.advanceTimersByTimeAsync(60_000)
  expect(await pending).toEqual({
    displayName: 'Amber Garden Guild',
    abbreviations: ['AGG'],
    domains: ['example.org'],
  })
})

it.each(['success', 'failure'])('clears the directory deadline after early %s', async (outcome) => {
  vi.useFakeTimers()
  const graph = vi.fn()
  if (outcome === 'success') graph.mockResolvedValue({ value: [] })
  else graph.mockRejectedValue(new Error('synthetic private body must not be logged'))
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  await readOrganisation('synthetic-owner', {
    user: vi.fn().mockResolvedValue({ email: 'reader@example.org', tenantId: 'synthetic-tenant' }),
    graph,
    env: {},
  })
  expect(vi.getTimerCount()).toBe(0)
  await vi.advanceTimersByTimeAsync(60_000)
  expect(graph.mock.calls[0][2].signal.aborted).toBe(false)
  expect(JSON.stringify(warn.mock.calls)).not.toContain('synthetic private body')
})

it('continues the real decision loop with the unknown warning after a stalled read', async () => {
  vi.useFakeTimers()
  const pending = readOrganisation('synthetic-owner', {
    user: vi.fn().mockResolvedValue({ email: 'invalid-email', tenantId: 'synthetic-tenant' }),
    graph: vi.fn(() => new Promise<never>(() => {})),
    env: {},
  })
  await vi.advanceTimersByTimeAsync(60_000)
  const decide = Object.assign(
    (async ({ spec }) => {
      if (!('labels' in spec)) throw new Error('Expected choice')
      return {
        probs: Object.fromEntries(
          spec.labels.map((label) => [label.id, label.id === 'answer' ? 1 : 0]),
        ),
        method: 'jev',
      }
    }) as DecideFn,
    { supportedTypes: ['choice'], limits: () => ({ contextWindow: 131072 }) },
  )
  const lookup = simpleLoop<Record<string, unknown>>(
    async () => ({
      action: { reasoning: 'done', tool_name: 'Return', tool_args: 'No match', is_final: true },
    }),
    [],
    { patternId: 'lookup' },
  )
  const run = harness(
    decisionLoop(
      { lookup: { pattern: lookup, description: 'Lookup' } },
      { decide, answer: 'Answer', patternId: 'orchestrator' },
    ),
  )
  const result = await withRunFrame({ organisation: await pending }, () => run('Our company?'))
  expect(result.context.events).toContainEqual(
    expect.objectContaining({
      type: 'warning',
      data: expect.objectContaining({
        task: 'organisation',
        message: expect.stringContaining('Organisation unknown'),
      }),
    }),
  )
})
