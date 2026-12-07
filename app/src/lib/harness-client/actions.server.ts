/**
 * Server Actions for Frontend
 *
 * Top-level "use server" module for SolidStart server actions.
 * Wraps harness-patterns for use in Solid components.
 *
 * Persistence: every public action authenticates the caller via the Entra
 * session (or VITE_DEV_BYPASS_AUTH) and scopes session reads/writes to that user.
 * The full UnifiedContext is stored as a single JSONB blob in Postgres —
 * see `lib/db/conversations.server.ts`.
 */
'use server'

import type { HarnessResultScoped } from '@hames-ai/harness-patterns'
import {
  loadSession,
  deleteSession,
  deleteSessions,
  evictPatterns,
  type SessionData,
} from './session.server'
import { runTurnAndPersist } from './turn.server'
import { getAgent, getAgentMetadata } from './registry.server'
import {
  listConversations as dbListConversations,
  promoteConversation as dbPromoteConversation,
  getConversationInferenceTier as dbGetConversationInferenceTier,
  setConversationPinned as dbSetConversationPinned,
  CONVERSATION_PIN_LIMIT,
  shareConversation as dbShareConversation,
  unshareConversation as dbUnshareConversation,
  getShareToken as dbGetShareToken,
  getConversationTurnState as dbGetConversationTurnState,
  type ConversationKind,
  type ConversationSource,
  type ConversationStatus,
} from '../db/conversations.server'
import { getAuthenticatedUser } from '../auth/server'
import { BYPASS_USER, isBypassEnabled } from '../auth/dev-bypass'
import {
  chooseConversationTier,
  privateInferenceOnly,
  resolveConversationTier,
  resolveTier,
  selfDeployedConfigured,
} from '../inference/tier.server'
import { getStoredInferenceTier } from '../db/user-prefs.server'
import { bedrockEuEnabled } from '@hames-ai/harness-baml/anthropic-transport.server'
import type { InferenceTier } from '../inference/config.server'
import { DEFAULT_AGENT_ID } from './agent-ids'
import { largeWakeInFlight, smallWakeInFlight } from '../inference/wake.server'
import {
  largeProvenWarm,
  pendingColdStartBoxes,
  pendingColdStartEstimate,
  smallProvenWarm,
  type ColdStartEstimate,
} from '../inference/cold-start.server'

// ============================================================================
// Auth helper
// ============================================================================

/**
 * Resolve the current user. In dev with the bypass enabled, returns the
 * shared `BYPASS_USER` so persistence works without a real Entra session.
 * See `lib/auth/dev-bypass.ts` for the gate.
 */
async function requireUser(): Promise<{ id: string; email: string }> {
  if (isBypassEnabled()) {
    return { id: BYPASS_USER.id, email: BYPASS_USER.email }
  }
  const u = await getAuthenticatedUser()
  return { id: u.id, email: u.email }
}

// ============================================================================
// Server Actions
// ============================================================================

/**
 * Process a user message using the default agent (`DEFAULT_AGENT_ID`).
 */
export async function processMessage(
  sessionId: string,
  message: string,
): Promise<HarnessResultScoped<SessionData>> {
  return processMessageWithAgent(sessionId, message, DEFAULT_AGENT_ID)
}

/**
 * Process a user message using a specific agent.
 */
export async function processMessageWithAgent(
  sessionId: string,
  message: string,
  agentId: string = DEFAULT_AGENT_ID,
): Promise<HarnessResultScoped<SessionData>> {
  const user = await requireUser()
  return runTurnAndPersist({
    mode: 'interactive',
    sessionId,
    userId: user.id,
    agentId,
    message,
  })
}

/**
 * Promote an action to a regular conversation (flip `kind`). Bound to the
 * sidebar's confirm-on-send gate. Scoped to the current user. Self-
 * authenticating — safe to expose as a server action.
 */
export async function promoteAction(sessionId: string): Promise<void> {
  const user = await requireUser()
  await dbPromoteConversation(sessionId, user.id)
}

/**
 * Clear a session — deletes the row from Postgres and evicts the in-memory
 * pattern cache.
 */
export async function clearSession(sessionId: string): Promise<void> {
  const user = await requireUser()
  await deleteSession(sessionId, user.id)
}

/**
 * Delete a batch of conversations for the current user (#71). One round
 * trip: ids that don't exist or belong to someone else are silently skipped
 * (`user_id` scoping in the DELETE), and the ids actually removed come back
 * so the sidebar can patch its cache from ground truth. Serves both the
 * per-row delete (one id) and select-mode bulk delete — one code path.
 */
export async function deleteConversationsBulk(ids: string[]): Promise<{ deleted: string[] }> {
  const user = await requireUser()
  // Dedupe and cap at the sidebar's list size — nothing legitimate selects
  // more rows than the list can show.
  const unique = [...new Set(ids)].slice(0, 200)
  const deleted = await deleteSessions(unique, user.id)
  for (const id of deleted) evictPatterns(id)
  return { deleted }
}

/** What a pin request did, plus the cap the server applied. `limit` rides along
 *  so the sidebar's refusal hint names the real number without keeping its own
 *  copy of it — the client cannot import the `.server` module that owns it. */
export interface PinResult {
  outcome: 'pinned' | 'unpinned' | 'cap_reached' | 'not_found'
  limit: number
}

/**
 * Pin or unpin a conversation for the current user (sidebar pin affordance).
 *
 * Self-authenticating, like every other export here: the owner comes from the
 * session via `requireUser()` and is never a parameter, so a browser can only
 * ever pin its own rows — a foreign id comes back 'not_found' rather than
 * touching someone else's conversation (SD-13).
 *
 * The {@link CONVERSATION_PIN_LIMIT} cap is applied in the repository's own
 * statement, not here: this is one caller of that rule and the UI is another,
 * so the check has to sit below both. A refused pin is a normal result, not an
 * exception — the sidebar renders it as a hint.
 */
export async function setConversationPinned(
  sessionId: string,
  pinned: boolean,
): Promise<PinResult> {
  const user = await requireUser()
  const outcome = await dbSetConversationPinned(sessionId, user.id, pinned)
  return { outcome, limit: CONVERSATION_PIN_LIMIT }
}

// ============================================================================
// Share by link (owner half)
// ============================================================================
//
// The three actions below MUTATE and READ sharing state and are owner-scoped
// through `requireUser()` like everything else in this module. The other half —
// the anonymous read a share link performs — is deliberately NOT here: it lives
// in `shared-conversation.server.ts`, alone, so that "this file's exports are
// all owner-scoped" stays a property of a whole file rather than of a habit
// (SD-13).

/** The current share state of one of the caller's conversations. `null` when it
 *  is not shared — and also when the id is not theirs or does not exist, which
 *  the owner's own dialog cannot reach and which keeps this from being a probe
 *  for whether an id exists. */
export async function getShareToken(sessionId: string): Promise<{ token: string | null }> {
  const user = await requireUser()
  return { token: await dbGetShareToken(sessionId, user.id) }
}

/**
 * Turn a conversation into a public-with-link one, or return the link it
 * already has (see `shareConversation` in the repository for why re-sharing
 * does not rotate).
 *
 * `token: null` means the mint matched no row of the caller's — in practice a
 * conversation with no persisted turn yet, which the dialog reports rather than
 * silently showing a dead link.
 */
export async function shareConversation(sessionId: string): Promise<{ token: string | null }> {
  const user = await requireUser()
  return { token: await dbShareConversation(sessionId, user.id) }
}

/** Revoke a share. Idempotent, and a no-op on an id that is not the caller's. */
export async function unshareConversation(sessionId: string): Promise<void> {
  const user = await requireUser()
  await dbUnshareConversation(sessionId, user.id)
}

/**
 * Get list of available agents (metadata only).
 */
export async function getAgentList(): Promise<
  Array<{
    id: string
    name: string
    description: string
    /** Per-agent greeting for an empty conversation — see `AgentConfig.welcome`. */
    welcome: string
    icon: string
    /** Accent-family token; resolve with `accentColor()` (lib/agent-palette). */
    accent: string
    servers: string[]
    /** Whether the agent runs in a sandbox — gates the support panel's Sandbox tab. */
    usesSandbox: boolean
  }>
> {
  return getAgentMetadata()
}

// ============================================================================
// Sidebar / persistence actions
// ============================================================================

export interface ConversationSummary {
  id: string
  agentId: string
  /** The agent's iconify class, pre-resolved from the registry so the
   *  sidebar needs no registry import and no second round trip (#60).
   *  Undefined when the agent no longer exists (e.g. removed agents). */
  agentIcon?: string
  /** The agent's accent-family token (see lib/agent-palette.ts), resolved
   *  from the registry alongside the icon. The client maps it to a hex via
   *  `accentColor()` — sending the token rather than the colour keeps a
   *  future light theme free to remap. Undefined for removed agents. */
  agentAccent?: string
  title: string | null
  /** 'conversation' | 'action' — drives the sidebar's segmented filter. */
  kind: ConversationKind
  /** 'chat' | 'post' | 'routine' — immutable provenance. */
  source: ConversationSource
  /** Lifted status — drives the in-flight spinner/badge. */
  status: ConversationStatus
  /** The tier this conversation's next turn runs on, already RESOLVED (never
   *  null): the row's own value, else this user's last-used, else the
   *  deployment default. The sidebar always shows a glyph, so it always needs
   *  an answer — and it must be the same answer the turn runner reaches, which
   *  is why both go through `resolveTier`. */
  inferenceTier: InferenceTier
  /** ISO 8601 — Date doesn't survive server-action serialization unscathed. */
  updatedAt: string
  /** When the user pinned this conversation, or null when it is not pinned.
   *  ISO 8601 for the same serialization reason as `updatedAt`. The sidebar
   *  reads only its presence (pinned or not); the ORDER BY that puts pinned
   *  rows on top is the server's, so there is one ordering rule, not two. */
  pinnedAt: string | null
}

/**
 * List the current user's conversations for the sidebar (newest first).
 *
 * Returns `[]` for an unauthenticated request rather than throwing — this
 * server action runs from a top-level `createResource` on page load, before
 * the AuthProvider has had a chance to redirect to signin. Throwing would
 * crash the route render.
 */
export async function listConversations(): Promise<ConversationSummary[]> {
  let userId: string
  try {
    userId = (await requireUser()).id
  } catch {
    return []
  }
  // The seed is read ONCE for the whole list, not per row: it is the same
  // value for every conversation this user owns, and 200 rows would otherwise
  // be 200 identical lookups.
  const [rows, seed] = await Promise.all([
    dbListConversations(userId),
    getStoredInferenceTier(userId),
  ])
  return rows.map((r) => ({
    id: r.id,
    agentId: r.agentId,
    agentIcon: getAgent(r.agentId)?.icon,
    agentAccent: getAgent(r.agentId)?.accent,
    title: r.title,
    kind: r.kind,
    source: r.source,
    status: r.status,
    inferenceTier: resolveTier(r.inferenceTier, seed, r.privateHistoryLocked),
    updatedAt: r.updatedAt.toISOString(),
    pinnedAt: r.pinnedAt ? r.pinnedAt.toISOString() : null,
  }))
}

/** What the switch beside the agent selector needs to render itself. */
export interface ConversationTierState {
  /** The tier this conversation's next turn will run on. */
  tier: InferenceTier
  /** False when the self-hosted endpoints are unconfigured — the switch renders
   *  its private position disabled rather than offering a choice the server
   *  refuses (and that `assertInferenceTier` would throw on). */
  selfDeployedAvailable: boolean
  /** Omitted on ordinary deployments to preserve the existing RPC response. */
  anthropicAvailable?: boolean
  anthropicUnavailableReason?: string
}

/**
 * The tier state for one conversation.
 *
 * Answers for an id that has no row yet — every chat before its first message —
 * by falling through to this user's last-used tier, which is exactly what that
 * chat's first turn will resolve. So the switch shows the truth from the moment
 * the composer is empty, rather than after the first answer lands.
 */
export async function getConversationTier(sessionId: string): Promise<ConversationTierState> {
  const user = await requireUser()
  const [stored, seed] = await Promise.all([
    bedrockEuEnabled()
      ? dbGetConversationInferenceTier(sessionId, user.id, true)
      : dbGetConversationInferenceTier(sessionId, user.id),
    getStoredInferenceTier(user.id),
  ])
  return {
    tier: resolveTier(stored, seed),
    selfDeployedAvailable: selfDeployedConfigured(),
    ...(privateInferenceOnly()
      ? { anthropicAvailable: false }
      : bedrockEuEnabled() && stored === 'self_deployed'
        ? {
            anthropicAvailable: false,
            anthropicUnavailableReason:
              'This conversation must stay private. Start a new conversation to select EU Anthropic.',
          }
        : {}),
  }
}

/**
 * Put this conversation on `tier`, and make it the user's seed for the next new
 * chat. Returns the state the switch should now show, so the control settles on
 * server truth rather than on its own optimistic guess — the server refuses the
 * private position on a deployment with no endpoint, and a switch that kept the
 * click would show one tier while the next turn ran on another.
 *
 * Owner-scoped by construction: `sessionId` names a conversation, never an
 * owner, and both writes are keyed by the session's resolved user. A foreign id
 * silently changes nothing rather than re-routing someone else's chat.
 */
export async function setConversationTier(
  sessionId: string,
  tier: unknown,
): Promise<ConversationTierState> {
  const user = await requireUser()
  const chosen = await chooseConversationTier(sessionId, user.id, tier)
  if (bedrockEuEnabled()) return getConversationTier(sessionId)
  return {
    tier: chosen,
    selfDeployedAvailable: selfDeployedConfigured(),
    ...(privateInferenceOnly() ? { anthropicAvailable: false } : {}),
  }
}

// Replay helper extracted to a dependency-free module so it can be unit-tested
// without dragging in the auth/DB import graph. Re-export the type for callers.
import { replayMessages, type ReplayedMessage } from '@hames-ai/agents/replay'
export type { ReplayedMessage }
// Server-computed link verdicts (#901 slice 1, ruling Q1): the recognised-host
// list stays server-side; only per-message verdicts cross with the content.
import { recognisedLinkHostsFor } from './link-verdicts.server'

export interface LoadedConversation {
  id: string
  agentId: string
  messages: ReplayedMessage[]
  /** Row kind — the chat view reads this to gate the promotion confirm on
   *  send (only actions prompt). Authoritative (from the DB), unlike the
   *  possibly-stale sidebar threads cache. */
  kind: ConversationKind
  /** Serialized UnifiedContext. The events array can be replayed by the UI
   *  to repopulate the graph and observability panel. */
  serialized: string
}

/**
 * Load a conversation for the current user. Returns the serialized context
 * plus a chat-ready replay of user/assistant messages.
 */
export async function loadConversation(sessionId: string): Promise<LoadedConversation> {
  const user = await requireUser()
  const loaded = await loadSession(sessionId, user.id)
  if (!loaded) {
    throw new Error('Conversation not found')
  }

  // Assistant messages carry the server-computed link verdicts for their own
  // links (#901 slice 1) — the one place history load could stamp them, so a
  // rehydrated transcript reviews links exactly as the live turn did.
  const messages = replayMessages(loaded.serializedContext).map((m) =>
    m.role === 'assistant' ? { ...m, recognisedLinkHosts: recognisedLinkHostsFor(m.content) } : m,
  )
  return {
    id: sessionId,
    agentId: loaded.agentId,
    messages,
    kind: loaded.kind,
    serialized: loaded.serializedContext,
  }
}

/** Whether a turn still holds a conversation, as a stalled stream's client asks it. */
export interface ConversationTurnState {
  status: ConversationStatus
  /** A turn holds the row; its persisted context is not this turn's result yet. */
  turnInFlight: boolean
  /**
   * The in-flight turn is waiting on a self-hosted box that is still starting:
   * the same estimate the chat's warming frame carries — and since #1057 the
   * same box names — for a page that was (re)loaded while the turn was already
   * in that wait (#1045). `null` when no turn holds the conversation, when the
   * turn is past the wait (including while only a keep-warm touch is in flight
   * against a warm box), or when the conversation does not run on the private
   * tier.
   */
  warming: (ColdStartEstimate & { boxes: ('large' | 'small')[] }) | null
}

/**
 * Whether this conversation's turn has finished, for a client whose live stream
 * stopped before the answer arrived (`turn-stream.ts`) — and, since #1045, for a
 * page that was (re)loaded mid-turn and has no stream at all: the turn runs on
 * server-side after its stream is lost or its reader went away, so the client
 * polls this and loads the persisted conversation once no turn holds it.
 * Plaintext columns only — no context is read, so polling it is cheap. `null`
 * for an id with no row of the caller's: the first turn may not have seeded it
 * yet.
 *
 * `warming` answers a different question than `turnInFlight`, and needs both of
 * its halves: the lease is ROW state and says a turn holds this conversation,
 * but a held conversation is not necessarily waiting on the GPU — the turn may
 * be past the wake and running normally. The wake is PROCESS state and says a
 * box start is in flight, but in flight for ANYONE — another user's turn, the
 * header button, a keep-warm touch — and a flight alone is not a START either:
 * keep-warm deliberately runs against boxes that are PROVEN warm but stale
 * (`keptWarm`, `wake.server.ts`), so a wake in flight must be ANDed with "not
 * proven warm" before it reads as a wait. Only the CONJUNCTION of the lease,
 * the tier, a flight and no proof of warmth says "this conversation is waiting
 * on the box", which is why none of the halves is answered alone here. The
 * warmth half is the same conjunction the header's `displayWarmth` makes, where
 * completion evidence outranks the flight — a keep-warm touch on a warm box
 * must not put a GPU countdown on a turn already past its wake, and with BOTH
 * boxes warm the in-flight check alone would ask `pendingColdStartEstimate`
 * with nothing left to estimate, which threw. The tier gates it
 * for the same reason: an Anthropic conversation whose neighbour woke the box
 * must not borrow its countdown. The conjunction is slightly wider than the
 * truth in one rare corner — this turn could be past its wake while a LATER
 * turn started a new one — and it is accepted: the estimate is the honest
 * process-wide figure, the notice clears on the next poll, and the alternative
 * would be per-conversation wake bookkeeping nobody asked for.
 */
export async function getConversationTurnState(
  sessionId: string,
): Promise<ConversationTurnState | null> {
  const user = await requireUser()
  const state = await dbGetConversationTurnState(sessionId, user.id)
  if (!state) return null
  if (!state.turnInFlight) return { ...state, warming: null }
  const tier = await resolveConversationTier(sessionId, user.id)
  if (tier !== 'self_deployed') return { ...state, warming: null }
  const now = Date.now()
  // Both halves of the wake read (#1045 review): in flight AND not proven
  // warm. See the doc above — the `waking` variable this replaced answered
  // "is any flight running" with a single `||`, which a keep-warm touch
  // against warm boxes turned into a thrown estimate and a false GPU wait.
  const starting =
    (largeWakeInFlight() && !largeProvenWarm(now)) || (smallWakeInFlight() && !smallProvenWarm(now))
  const outstanding = starting ? pendingColdStartEstimate(now) : null
  return {
    ...state,
    // `pendingColdStartEstimate` cannot be null while `starting` holds (the
    // conjunction above names a box nothing proves warm, so that box's figure
    // is in the list it reduces over) — but the type does not carry the proof,
    // so the guard is written out rather than asserted.
    warming: outstanding !== null ? { ...outstanding, boxes: pendingColdStartBoxes(now) } : null,
  }
}

/**
 * Regenerate the LLM-authored title for an existing conversation. Bound
 * to the sidebar's hover-reveal ↻ button. Loads the session's stored
 * context, runs the minimal title-generator harness agent against the
 * most recent user message, and persists the result via
 * `updateConversationTitle()` (bypasses the COALESCE-sticky upsert).
 *
 * Returns the new title on success, or null when the conversation has
 * no user messages, isn't found, or the LLM call fails — silent failure
 * leaves the existing title in place.
 */
export async function regenerateConversationTitle(sessionId: string): Promise<string | null> {
  const user = await requireUser()
  const loaded = await loadSession(sessionId, user.id)
  if (!loaded) return null
  const { deserializeContext } = await import('@hames-ai/harness-patterns')
  const { runRegenerateTitle } = await import('@hames-ai/agents/agents/title-generator.server')
  const { agentDeps } = await import('./session.server')
  const ctx = deserializeContext(loaded.serializedContext)
  return runRegenerateTitle(ctx, sessionId, user.id, agentDeps())
}
