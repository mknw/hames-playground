/**
 * Which inference tier a CONVERSATION runs on — Server Only.
 *
 * The tier used to be a property of the user (`user_prefs.inference_tier`, one
 * row, read once per turn). It is now a property of the conversation, because
 * the two things a person actually wants are per-thread: start an Anthropic
 * chat while a private one is still waking, and keep a thread that must stay
 * on company infrastructure there whatever they did in the last one.
 *
 * ## The resolution order, and what each step means
 *
 *   1. **The conversation's own column** — `conversations.inference_tier`. Set
 *      by the switch beside the agent selector, and recorded by the first turn
 *      of every conversation (`saveConversation`'s COALESCE), so a thread that
 *      has ever run has a tier of its own.
 *   2. **The user's last-used tier** — `user_prefs.inference_tier`, which is
 *      now a SEED rather than a setting: every flip writes it, so a new
 *      conversation starts where the last one left off. This is the step a
 *      brand-new chat takes, since its row does not exist until its first turn.
 *   3. **The deployment default** — `defaultInferenceTier()`: the private tier
 *      when its endpoints are configured, Anthropic when they are not. The
 *      second half is a fail-closed constraint rather than a second policy —
 *      see that function.
 *
 * The narrowing lives here rather than in the repository: `conversations.
 * server.ts` returns the column verbatim so that the db bootstrap's import
 * graph stays clear of `clients.server.ts` and its module-load assert (the
 * reason is written on `StoredInferenceTier`). A value this build does not
 * recognise therefore falls to step 2, which is what an unknown tier should do
 * — putting it in the run frame's `inference` slot would be a silent no-op that reads
 * like a choice.
 *
 * Deliberately NOT a `'use server'` module: both functions take a `userId`,
 * which would let a browser caller choose whose conversation to read or
 * re-route. The RPC surface is `harness-client/actions.server.ts`, which
 * resolves the owner from the session and passes it in — the same contract
 * `turn.server.ts` and `db/user-prefs.server.ts` carry.
 */
import { normalizeStoredInferenceTier } from './tier-value'
import { bedrockEuEnabled } from '@hames-ai/harness-baml/anthropic-transport.server'
import { assertServerOnImport } from '@hames-ai/harness-patterns/assert.server'
import {
  getConversationInferenceTier,
  setConversationInferenceTier,
} from '../db/conversations.server'
import {
  defaultInferenceTier,
  getStoredInferenceTier,
  setStoredInferenceTier,
} from '../db/user-prefs.server'
import { privateInferenceOnly, selfDeployedConfigured, type InferenceTier } from './config.server'

assertServerOnImport()

/**
 * The tier a conversation's next turn runs on: its own, else the user's
 * last-used, else the deployment default.
 *
 * Takes the stored column rather than reading it, so the two callers that
 * already hold a row — the sidebar list, which resolves 200 of them against
 * one seed — do not pay a lookup each. {@link resolveConversationTier} is the
 * lookup.
 */
export function resolveTier(
  conversationTier: string | null,
  seed: InferenceTier | null,
  privateHistoryLocked = false,
): InferenceTier {
  // Old rows remain historical facts; their next turn is clamped to private.
  if (privateInferenceOnly()) return 'self_deployed'
  if (bedrockEuEnabled() && privateHistoryLocked) return 'self_deployed'
  const stored = normalizeStoredInferenceTier(conversationTier)
  if (stored) return stored
  return seed ?? defaultInferenceTier()
}

/**
 * The tier `sessionId`'s next turn runs on, for the owner `userId`.
 *
 * An unknown or unowned id is not an error here: it is a conversation that does
 * not exist yet, which is every chat before its first message. It resolves
 * through the seed, and the tier it lands on is what the first turn records on
 * the row it creates.
 *
 * Both reads are indexed single-row lookups and independent, so they go
 * together — this runs once per turn, in front of the run.
 *
 * **`allSettled`, not `all`: the two reads are independent and their failures
 * must be too.** They are not symmetric — the column is queried directly, while
 * the seed first awaits `ensureSchema()` (`db/user-prefs.server.ts`), which has
 * its own persistent failure mode — and under `Promise.all` either rejection
 * discarded both. A conversation the user had PINNED to the private tier then
 * resolved through the caller's fail-open, which is `activeInferenceTier()`. That
 * used to follow the env flag: on the deployment shape `docs/PREVIEW.md` explicitly
 * allows (endpoints configured, `USE_SELF_DEPLOYED_INFERENCE` unset) it was Anthropic,
 * so a seed lookup failing sent a private thread to the public provider while its
 * sidebar glyph still said otherwise. Under the one tier rule that fall-open
 * lands on the self-deployed tier (refused when unconfigured), never on Anthropic.
 *
 * The failure policy of each half, named rather than inherited:
 *   - **seed read fails** → the column decides alone; a recorded tier is the
 *     stronger fact anyway, and the seed is only consulted when there is none.
 *   - **column read fails in EU mode** → private, because the history lock
 *     could not be read and a public seed must never release that history.
 *   - **column read fails otherwise** → the seed decides, i.e. the user's last-used tier
 *     instead of the deployment's env flag. Still a fall-back, and still an
 *     un-pinned one, but a nearer answer than the caller's.
 *   - **both fail** → `defaultInferenceTier()`, which is fail-closed by
 *     construction. A total read failure that reaches `activeInferenceTier()`
 *     with no tier in the frame lands on the host's default tier (the
 *     self-deployed tier), which is refused when it is not configured — no
 *     longer a fall-open (#303); it is the caller's, not this resolver's.
 */
export async function resolveConversationTier(
  sessionId: string,
  userId: string,
): Promise<InferenceTier> {
  const [stored, seed] = await Promise.allSettled([
    bedrockEuEnabled()
      ? getConversationInferenceTier(sessionId, userId, true)
      : getConversationInferenceTier(sessionId, userId),
    getStoredInferenceTier(userId),
  ])
  // One line per rejected half, because `allSettled` is what makes each failure
  // survivable and also what makes it INVISIBLE: it is now the only place either
  // read's failure is observable at all, the caller's `.catch()`
  // (`turn.server.ts`) no longer being reachable. Which half failed is the whole
  // content of the diagnostic — the two fall back in different directions, and
  // the column's failure is the one that routes a PINNED thread on something
  // else while its sidebar glyph still shows the column that was not read.
  // Warn and continue: the policy above is deliberate, so this reports the
  // degradation rather than changing it.
  if (stored.status === 'rejected') {
    console.warn(
      `[tier] could not read conversation ${sessionId}'s own inference tier; resolving without it:`,
      stored.reason,
    )
    // A public seed cannot release a history whose lock could not be read.
    if (bedrockEuEnabled()) return 'self_deployed'
  }
  if (seed.status === 'rejected') {
    console.warn(
      `[tier] could not read the last-used inference tier for ${userId}; resolving without it:`,
      seed.reason,
    )
  }
  return resolveTier(
    stored.status === 'fulfilled' ? stored.value : null,
    seed.status === 'fulfilled' ? seed.value : null,
  )
}

/**
 * Put one conversation on `tier`, and make it this user's seed for the next new
 * chat. Returns the tier now in force for that conversation.
 *
 * **Both writes, always, and the order matters only for the failure case.** The
 * seed is what a conversation with no row yet resolves through, so a flip made
 * before the first message has nowhere else to land; the row write is what
 * makes a flip stick to THIS conversation once one exists. A flip on a
 * conversation that has not been persisted yet is therefore a seed write and
 * nothing more, and the pre-seed of its first turn copies it onto the row.
 *
 * **`'self_deployed'` is refused when the endpoint is unconfigured**, exactly as the
 * header switch it replaces refused it: storing it would leave a row that
 * `assertInferenceTier` throws on, turning one click into a chat that cannot
 * take another message — and the one thing that must never happen instead, a
 * quiet fall-through to Anthropic, is refused by design upstream. The switch
 * renders that position disabled for the same reason; this is the server half,
 * because a disabled control is a courtesy and not a gate.
 */
export async function chooseConversationTier(
  sessionId: string,
  userId: string,
  requested: unknown,
): Promise<InferenceTier> {
  // A tab opened before the rename still posts the old literal; it is read as the
  // same tier (and only that one) and everything below sees, and stores, the new one.
  const tier = normalizeStoredInferenceTier(requested)
  if (!tier) {
    throw new Error(`Unknown inference tier: ${JSON.stringify(requested)}`)
  }
  if (privateInferenceOnly() && tier === 'anthropic') {
    throw new Error('Anthropic is disabled: this deployment allows private inference only.')
  }
  if (tier === 'self_deployed' && !selfDeployedConfigured()) {
    throw new Error(
      'The self-hosted inference endpoint is not configured on this deployment, so it cannot ' +
        'be selected. Set LARGE_LLM_BASE_URL, LARGE_LLM_API_KEY and ' +
        'SMALL_LLM_BASE_URL (see app/.env.example).',
    )
  }
  // Owner-scoped both sides: the row write no-ops on someone else's id, and the
  // seed is keyed by the resolved user. Neither takes an owner from the caller.
  //
  // SEQUENTIAL, row first, rather than a concurrent pair. The seed is the
  // observable half — it is one row per user, so it is what a test or another
  // reader can wait on — and doing them concurrently lets it commit while the
  // conversation's own write is still in flight, i.e. a window in which the
  // choice looks landed and the conversation is still on the old tier. Ordering
  // them makes the seed's arrival imply the row's. It also fails in the better
  // direction: a row write that throws leaves the seed alone, so a failed flip
  // does not silently re-aim the user's next new chat.
  if (bedrockEuEnabled()) {
    await setConversationInferenceTier(sessionId, userId, tier, true)
  } else {
    await setConversationInferenceTier(sessionId, userId, tier)
  }
  await setStoredInferenceTier(userId, tier)
  return tier
}

/** Whether the private tier may be OFFERED on this deployment — the switch's
 *  disabled state. Re-exported here so the one server action behind the switch
 *  has a single import for everything it answers. */
export { privateInferenceOnly, selfDeployedConfigured }
