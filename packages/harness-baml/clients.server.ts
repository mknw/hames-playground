/**
 * Client resolution — Server Only
 *
 * Mostly a read-only MIRROR of which BAML client each role runs on: the
 * `client X` line on each function in `baml_src/` is what routes a call, and
 * `CLIENT_BY_ROLE` only restates it for prompt budgeting (see "budgeting, not
 * routing" on that map below). The ONE exception is `clientOverrideFor()`,
 * which really does route — it returns a per-call `client` override that a
 * call site spreads into its BAML options bag, and it is non-empty only while
 * the active tier is private (including a host-enforced private-only deployment).
 *
 * Every BAML function declares an Anthropic-only chain in `baml_src/` —
 * `ControllerAnthropic`, `CriticAnthropic`, and so on. That is what runs
 * unless a single opt-in env flag says otherwise (see `USE_SELF_DEPLOYED_INFERENCE`
 * below); no other configuration re-points a call. The mixed-provider chains
 * that used to be swapped in by `USE_MIXED_CHAINS=1` (`ControllerFallback` &c.
 * across Groq / OpenRouter / OpenAI) were removed 2026-08-24 — their combined
 * rate limits made dev iteration too noisy, and one provider is also one
 * processor to paper. See ADR-0001.
 *
 * What survives is the role → client map below, which is how callers learn the
 * name of the model actually behind a call (its context window, its output
 * cap) without hardcoding a client name at the call site. A future provider —
 * a local or self-hosted chain — slots in by re-pointing the `client` lines in
 * `baml_src/` AND updating this map to match; the map alone would only
 * re-budget prompts for a model no call actually reaches.
 *
 * **`USE_SELF_DEPLOYED_INFERENCE=1`** takes the other seam — a per-call `client`
 * override, so no `client` line moves and the default posture is one env var
 * away in both directions. It re-points the roles in
 * `SELF_DEPLOYED_CLIENT_BY_ROLE` at `LargeQwen`, the
 * company-hosted vLLM deployment declared in `baml_src/large-client.baml`.
 * Confidential compute is the point — those prompts stay on infrastructure the
 * company controls. Three properties are deliberate:
 *
 * - **All-or-nothing per RUN.** A tier decision routes every mapped role for
 *   the whole turn — there is still no per-call, per-agent or sampling
 *   variant, because the endpoint scales to zero and billing follows activity:
 *   one warm box for a session is cheaper than a cold start per stray call.
 *   What changed for the preview (2026-08-25) is the *granularity of the
 *   decision*, not its scope: the tier rides the RUN FRAME's `inference` slot
 *   (`@hames-ai/harness-patterns/run-frame.server`), so one user's turn can run on
 *   a different tier than another's while everything inside that turn stays on
 *   one tier. The process default for anything running outside a frame, or
 *   inside one whose slot nobody filled, is the host policy's default tier
 *   (see `tier.server.ts`); `USE_SELF_DEPLOYED_INFERENCE` is only the
 *   boot-time switch that the tier must be configured.
 * - **No host policy changes nothing.** With no host policy registered and no
 *   scope, the package's fallback tier is Anthropic: `clientOverrideFor()`
 *   returns `undefined`, no options bag gains a `client` key, and every
 *   function runs the Anthropic chain it declares. With a host policy whose
 *   default is the self-deployed tier, a run that names no tier is on that tier
 *   or refused when it is not configured; it never falls through to Anthropic.
 * - **Misconfiguration fails closed, loudly.** A flag that is on with a
 *   missing or malformed endpoint throws at module load rather than falling
 *   back to Anthropic: a silent fallback would send confidential prompts to
 *   the provider the operator just asked to avoid, which is the one failure
 *   this flag exists to prevent.
 *
 * EVERY role is in the self-deployed map — there is no longer an exception. `router`,
 * `planner` and `describe` were held out until 2026-08-26 on latency and cost
 * grounds; the owner overruled that (the router is handed the user's raw
 * message and describe is handed tool results verbatim). `screen`, the
 * injection screen, was held out on the separate SD-4 / SA-M5 grounds below,
 * and the owner overruled THAT the same day, in these terms: **no call made
 * under the private tier may be sent to any public AI provider** (owner
 * decision 2026-08-26, answer 7; no exception was sought).
 *
 * So a self_deployed-tier turn now sends NO BAML call off the box. Two things that
 * claim does not cover, stated rather than rounded off:
 *
 * - It is about MODEL calls routed through this file. `EMBEDDINGS_PROVIDER`
 *   (`docs/DATA_STASH.md`) has its own route: boot refuses any provider that is
 *   not `local` or declared trusted in code, so `openrouter` cannot send the
 *   user's query text to a third party, but it is a different seam.
 * - The screen's move buys the posture and costs a MEASUREMENT: `LargeQwen` is
 *   unmeasured on the two properties a screener needs (see the map entry). The
 *   trade was made knowingly, so the honest record is "accepted, unmeasured,
 *   measurable" — the eval suite's `screen-on-the-tier` scenario is where the
 *   measurement lands, not a promise in a comment.
 *
 * **The private tier is TWO models, not one** (owner decision 2026-08-26). The
 * heavy roles take `LargeQwen`, the 27B; `describe` takes `SmallQwen`, the
 * 4B summarizer reached over `SMALL_LLM_BASE_URL` (the #256 env-vars-only
 * contract — "local" names the wire format, not the machine). Summarization is
 * the highest-frequency, lowest-value call in the repo and it was making a
 * scale-to-zero 27B the latency floor of every tool result; the 4B is the model
 * the role was designed around (`baml_src/local-client.baml`). What did NOT
 * follow it is the `screen`, which stays on the 27B: SD-4's separation exists so
 * that a describe flip cannot carry prompt-injection screening onto a 4B, and
 * this is the flip it was written for.
 *
 * Which makes the tier's configuration a CONJUNCTION, and the failure loud:
 * `assertPrivateTierConfigured` (in `lib/inference/config.server.ts`) demands
 * both endpoints. A private tier
 * with no small endpoint does not descale describe back onto the 27B — that
 * would be a routing change nobody asked for, made silently, on the role handed
 * tool results verbatim (SD-10). It refuses the tier instead.
 *
 * ## The host seam (PR-1a of the #225 extraction)
 *
 * This module is package-shaped: it ships in v1 and must not import host-app
 * code — an installed tarball cannot resolve it (the same exit criterion
 * #342/#346 gave `harness-patterns`). So everything APP-side it used to reach
 * for directly — the model tables, the `USE_SELF_DEPLOYED_INFERENCE` boot-time check, the
 * endpoint asserts, the cold-start wake hook, the EUR rates — is FED IN instead:
 * the host calls the three `configure*` accessors below at its composition root
 * (`lib/inference/config.server.ts`), and this module reads them through
 * module-level accessors with safe package-side defaults. Mirroring #342's
 * shape: the host opens a scope or passes config; the module never imports back
 * into host policy. The scope the tier rides is no longer this module's: it is
 * the RUN FRAME's `inference` slot, opened by core's harness entry points
 * (issue #374, rulings Q17–Q19). That is the ONE import this package takes from
 * the frame, and it is what makes five ambient stores one — see
 * {@link activeInferenceTier}. The store lives on a `globalThis` symbol in core,
 * so two resolved copies of that package still share one frame; the
 * dual-instance failure `clients-seam.test.ts` was written for is now pinned in
 * core's `run-frame.test.ts` as well.
 */

import { applyLegacyInferenceEnv } from './inference-env.server'
import { assertServerOnImport } from '@hames-ai/harness-patterns/assert.server'
import { currentRunFrame } from '@hames-ai/harness-patterns/run-frame.server'
import {
  activeInferenceTier,
  assertInferenceTier,
  configureInferencePolicy,
  notePrivateCallStart,
  onExplicitAnthropicTier,
  privateInferenceOnly,
  type InferenceTier,
  type InferenceTierPolicy,
} from './tier.server'
import type { ModelLimits, CostBasis } from '@hames-ai/harness-patterns/types'
// TYPE-ONLY by design: this module owns the routing seam and reads the
// consumer layer's SHAPE, while `consumer-clients.server.ts` imports the seam
// itself. A value import here would make the consumer module load whenever the
// tier module does — the direction the #225 extraction already ruled out for
// host code, applied one hop closer to the package.
import type { BamlClientOverride, ClientOverride } from './consumer-clients.server'
import {
  bedrockEuEnabled,
  assertAnthropicTransportConfigured,
  BEDROCK_EU_CLIENT_BY_ROLE,
} from './anthropic-transport.server'
import { largeOnOpenRouter } from './inference-env.server'
import {
  configuredReasoningPatterns,
  reasoningEnabledFor,
  type ReasoningPattern,
  PRIVATE_REASONING_ROLES_ENV,
} from './reasoning-roles.server'

assertServerOnImport()
applyLegacyInferenceEnv()

// The tier vocabulary and its readers live in `tier.server.ts` (the ONE tier
// rule, which also registers `effectiveTier()` into core's run frame); they are
// re-exported so every existing import path keeps working.
export {
  activeInferenceTier,
  assertInferenceTier,
  configureInferencePolicy,
  onExplicitAnthropicTier,
  privateInferenceOnly,
  type InferenceTier,
  type InferenceTierPolicy,
}

// ============================================================================
// THE HOST SEAM — where the app's configuration is FED IN (PR-1a)
//
// Three `configure*` accessors, called ONCE at the host's composition root
// (`lib/inference/config.server.ts`). Each store starts from a safe
// package-side default so an unregistered consumer degrades loudly or
// harmlessly rather than mis-routing:
//
// - model tables: unknown clients already fell through (`getContextWindow`
//   → 16 384, `limitsFor` → undefined cap), so empty tables degrade the same
//   way an unknown client name always did;
// - tier policy: the default tier is 'anthropic' (no confidential traffic
//   without registration) and a 'self_deployed' scope with no reachability assert is
//   REFUSED, not opened — fail closed, like every gate on this tier;
// - wake hook: absent means no notice, a degraded UX but never a wrong route;
// - cost rates: the two literal fallbacks below, pinned equal to the app's
//   `DEFAULT_EUR_PER_USD` / `DEFAULT_LARGE_LLM_EUR_PER_HOUR` by
//   `clients-seam.test.ts` so the copies cannot drift silently.
// ============================================================================

/** The two model tables the host feeds in — the VALUES of `settings.ts`'s
 *  `CLIENT_MAX_OUTPUT_TOKENS` and `MODEL_CONTEXT_WINDOWS`. The tables themselves
 *  stay host-side beside `baml_src/` (SA-C2: every leaf declaring `max_tokens`
 *  in `baml_src/` must be mirrored there, enforced by `client-output-caps.test.ts`);
 *  only the READING moved here (Lane A5's property — the pattern layer asks
 *  this seam, never the table). */
export interface ModelTables {
  maxOutputTokens: Readonly<Record<string, number | undefined>>
  contextWindows: Readonly<Record<string, number>>
}

let modelTables: ModelTables = { maxOutputTokens: {}, contextWindows: {} }

/** Feed the host's model tables in. Called once at the composition root. */
export function configureModelTables(tables: ModelTables): void {
  modelTables = tables
}

/** EUR rates the host bills under, read per call by `computeEventMetrics`
 *  (baml-adapters.server.ts) so an operator changing a rate mid-process is
 *  seen by the next step. */
export interface CostRates {
  eurPerUsd: () => number
  largeEurPerHour: () => number
}

// Package-side fallbacks, deliberately LITERALS: settings.ts is client-safe
// and cannot be imported here (the extraction's one direction rule). Kept
// equal to the app's DEFAULT_EUR_PER_USD / DEFAULT_LARGE_LLM_EUR_PER_HOUR by
// clients-seam.test.ts — the same deliberate-copy-with-a-pin pattern as
// TIME_PRICED_CLIENTS in settings.ts.
const SEAM_DEFAULT_EUR_PER_USD = 0.86
const SEAM_DEFAULT_LARGE_LLM_EUR_PER_HOUR = 4.598976592

let costRates: CostRates = {
  eurPerUsd: () => SEAM_DEFAULT_EUR_PER_USD,
  largeEurPerHour: () => SEAM_DEFAULT_LARGE_LLM_EUR_PER_HOUR,
}

/** Feed the host's EUR rates in. Called once at the composition root. */
export function configureCostRates(rates: CostRates): void {
  costRates = rates
}

/** Internal accessors — `computeEventMetrics` reads these per step, not the
 *  configure functions, so an operator changing a rate mid-step prices two
 *  attempts of one call the same way. */
export function activeCostRates(): CostRates {
  return costRates
}

/** The cost ESTIMATOR the host registers — settings.ts's `estimateLlmCostEur`,
 *  whose CLIENT_PRICING table is app pricing config (SA-C2 family) and stays
 *  host-side beside the client-safe UI that renders it. Structural type: the
 *  host's function is assignable without sharing a nominal type. */
export interface CostEstimate {
  costEur: number
  noCacheEur: number
  basis: CostBasis
  rates?: { inPerMTok: number; outPerMTok: number }
  timeRate?: { eurPerHour: number; durationMs: number }
}

export type CostEstimator = (
  tokens: {
    inputUncachedTokens: number
    inputCacheReadTokens: number
    inputCacheWriteTokens: number
    outputTokens: number
  },
  clientName?: string,
  opts?: {
    durationMs?: number
    eurPerUsd?: number
    eurPerHour?: number
    /** The provider-reported call cost in USD (the fourth basis, `'provider'`). */
    providerCostUsd?: number
  },
) => CostEstimate | undefined

export interface CostPricing {
  estimate: CostEstimator
  /** @deprecated Single-client compatibility form; uses largeEurPerHour.
   * Includes usage-less attempts for this client in the cost floor. */
  timePricedClient?: string
  /** Per-client rate readers, resolved once per step. Includes usage-less
   * attempts in pricing; missing timing leaves the step cost unknown. */
  timePricedClients?: Readonly<Record<string, () => number>>
}

let costPricing: CostPricing = {
  estimate: () => undefined,
  timePricedClient: undefined,
}

/** Feed the host's cost estimator in. Called once at the composition root. */
export function configureCostPricing(pricing: CostPricing): void {
  costPricing = pricing
}

export function activeCostPricing(): CostPricing {
  return costPricing
}

// ---------------------------------------------------------------------------
// THE CONSUMER LAYER (issue #374 D1 — bring your own provider or model)
//
// One module-level `ClientOverride`, fed in by the host (or any consumer) via
// `configureConsumerClients` and composed ON TOP of the built-in tier inside
// `clientOverrideFor` below — the one function every adapter call site spreads
// and the one the reference host also feeds to the agents package as
// `AgentDeps.clientOverride`. Composition lives HERE, at the meeting point of
// the two routing paths, so the precedence is explicit rather than accidental:
//
//   - a role the consumer MAPS takes the consumer's client (registry + primary)
//     over the built-in tier, whatever the tier scope says;
//   - a role the consumer does not map falls through to `selfDeployedClientFor`
//     untouched — the declared Anthropic chain, or the built-in private tier
//     under a self-deployed tier scope;
//   - with no layer registered this module behaves exactly as it did before
//     the layer existed.
//
// The `screen` role is covered by the same rule by construction: `byRole` is
// keyed by role (SA-M5 / SD-4), so mapping `describe` never moves the screen.
let consumerClients: ClientOverride | undefined

/** Feed the consumer's client layer in (or clear it with `undefined`). Called
 *  once at the composition root, beside the other `configure*` accessors;
 *  `consumer-clients.server.ts`'s `activateConsumerClients` is the convenience
 *  wrapper that keeps the consumer's imports to one subpath. */
export function configureConsumerClients(override: ClientOverride | undefined): void {
  consumerClients = override
}

/** The active consumer layer, if any — introspection for tests and the frame
 *  lane's lift, not a second routing path. */
export function activeConsumerClients(): ClientOverride | undefined {
  return consumerClients
}

/** The LEAF output cap for a client name, from the host-fed table — the
 *  lookup `hitOutputCap` stamping uses (Lane A3). `undefined` for an unknown
 *  client, exactly as the table's own absence behaved. */
export function maxOutputTokensFor(clientName?: string): number | undefined {
  return clientName ? modelTables.maxOutputTokens[clientName] : undefined
}

export type BamlRole =
  | 'controller' // ActorController + LoopController
  | 'planner' // Planner
  | 'critic' // Critic
  | 'compactExecution' // Synthesize
  | 'router' // Router
  // The summarization tier — EIGHT functions (six at the 2026-08-26 flip, plus
  // the two memory functions of #419). The canonical list (and the ninth
  // function, `screen`, that shares the chain) is on the
  // DescribeAnthropic block in baml_src/anthropic-only.baml.
  | 'describe'
  | 'screen' // ScreenUntrustedContent (withInjectionGuard's opt-in LLM layer)
  // The systemone decision transport.
  | 'decide'
  // The organizational-knowledge hook's read-only draft loop (LoopController),
  // its own role so the model it runs on is its own map line (FRONT ruling A,
  // 2026-11-04, `docs/plan/org-knowledge-hook.md`, LD-20 and LD-23).
  | 'orgDraft'

/** The BAML-declared client per role — the Anthropic-only chain each function
 *  declares in `baml_src/`. Keep in sync with the `client X` lines there.
 *
 *  BUDGETING, NOT ROUTING. Every reader of this map feeds the name to
 *  `getContextWindow()` or `CLIENT_MAX_OUTPUT_TOKENS`; none of them passes a
 *  client to BAML. Changing an entry therefore re-sizes prompts and describe
 *  batches for a model the calls do not go to — a silent mis-budget, not a
 *  re-point. The re-point is the `client` line in `baml_src/`; this map is the
 *  mirror that has to follow it. */
const CLIENT_BY_ROLE: Record<BamlRole, string> = {
  controller: 'ControllerAnthropic',
  planner: 'PlannerAnthropic',
  critic: 'CriticAnthropic',
  compactExecution: 'SynthesizerAnthropic',
  router: 'RouterAnthropic',
  describe: 'DescribeAnthropic',
  // The injection screen has its OWN role rather than riding `describe`, and
  // the separation is UNCHANGED by the 2026-08-26 decision that moved both to
  // the self-hosted tier. What it protects is not "the screen stays on
  // Anthropic" — it never was. It is that the screen's client can only ever be
  // moved DELIBERATELY: a screen is only worth running on a model that (a)
  // cannot be talked out of reporting by the very content it reviews and (b)
  // copies `spans` VERBATIM — the guard locates and neutralizes them
  // character-for-character, so a paraphrased span is a missed injection. Both
  // are what a cheap summarization model is worst at, and `describe` is the
  // role most likely to be re-pointed at one. With one role, re-pointing
  // summarization would carry prompt-injection screening along as a side
  // effect; with two, moving the screen is its own line, its own owner
  // decision and its own eval scenario. That is exactly what happened
  // (SA-M5 / SD-4): `SELF_DEPLOYED_CLIENT_BY_ROLE` below now names both roles, on the
  // record, rather than one edit having moved both.
  //
  // AND THEN THE HYPOTHETICAL HAPPENED. On 2026-08-26 `describe` was re-pointed
  // at `SmallQwen` — a 4B summarizer — on the private tier, which is
  // literally the "re-pointed at a cheap summarization model" this comment had
  // been describing in the abstract since SA-M5. The screen did not move: it is
  // its own line naming `LargeQwen`, a 27B. This is the role separation paying
  // for itself once, in production, and it is worth noting that the mechanism
  // that saved it was two map lines rather than any test — the tests pin the
  // outcome, the separation is what made the outcome possible to get right.
  //
  // NOTE the asymmetry that survives all of this: the separation exists only
  // HERE. In BAML both roles name the same `DescribeAnthropic` chain, so
  // re-pointing THAT chain still moves the screen implicitly — see the block on
  // it in anthropic-only.baml. The accident this role guards against is still
  // live; only the private tier's deliberate move is settled.
  screen: 'DescribeAnthropic', // injection-screen.baml's declared client
  // Public systemone transport; no BAML leaf.
  decide: 'JevDecide',
  // LoopController's declared client: on the Anthropic tier the draft runs on
  // the controller chain, unmoved.
  orgDraft: 'ControllerAnthropic',
}

/**
 * The roles a self_deployed tier decision re-points at the self-hosted deployment
 * (`baml_src/large-client.baml`).
 *
 * EVERY role is here. That is the 2026-08-26 owner decision and
 * it replaced a narrower map: `router`, `planner` and `describe` were held out
 * on latency and cost grounds — short, cheap, high-frequency calls that would
 * make a scale-to-zero box the latency floor of every turn. The owner's
 * ruling was that the router was never a special case, and the exclusion cost
 * more than it bought: the router sees the user's raw message and `describe`
 * is handed tool results verbatim (SD-10 — those results can carry mail
 * bodies, calendar entries and file contents), so the private tier was
 * shipping off-box precisely the two payloads it exists to keep. Latency is a
 * preference; the leak was the posture.
 *
 * `screen` — the injection screen — was the last exception, and it is one no
 * longer. It was held back on the SA-M5 / SD-4 grounds recorded on
 * `CLIENT_BY_ROLE` above: `LargeQwen` is unmeasured both on refusing to be
 * talked out of reporting by the content it reviews and on copying matched
 * spans VERBATIM, and a paraphrased span is a missed injection. The owner
 * settled it on 2026-08-26 (answer 7) on a rule that outranks the measurement
 * gap rather than dismissing it: **no call made under the private tier may be
 * sent to any public AI provider**, and no exception was sought. So the screen
 * moves, the trade is accepted, and the measurement is now OWED rather than
 * pending — the eval suite's `screen-on-the-tier` scenario is where it lands
 * (spans verbatim, injection still reported, on whichever client the run
 * routes). Read that scenario's report before concluding the screen works here.
 *
 * The role SEPARATION is untouched by this and must stay: it is what made this
 * an owner decision with its own line rather than a side effect of moving
 * summarization. See `CLIENT_BY_ROLE` above.
 *
 * NOT EVERY ROLE HERE NAMES THE SAME CLIENT, since 2026-08-26. `describe` names
 * `SmallQwen`. Read the values, never the key set, when you want to know
 * where a role's calls land — `Object.keys(SELF_DEPLOYED_CLIENT_BY_ROLE)` answers "does
 * the tier move this role", which is a different question and the one
 * `TIER_SWITCHED_FUNCTIONS` asks.
 *
 * ADDING A ROLE HERE IS NOT ENOUGH ON ITS OWN — the call site for that role
 * must also spread `clientOverrideFor(role)` into its BAML options bag, or the
 * entry reads like routing and changes nothing. `clients-self-deployed.test.ts` pins
 * that both halves exist for every role in this map, `screen` included: the
 * scan that used to require `clientOverrideFor('screen')` to appear NOWHERE now
 * requires the map entry AND the spread inside `b.ScreenUntrustedContent(...)`'s
 * own argument list — extracted by balanced parens, not grepped, because a decoy
 * two statements below the call defeated the regex version. Removing either half
 * is red on its own.
 *
 * EXPORTED for the two consumers that need the VALUES rather than the keys:
 * `metrics/usage-recorder.server.ts` (which client names count as private-tier
 * traffic, so a describe call on the 4B is not counted as an Anthropic call) and
 * the tests that render one request per routed function and have to know which
 * client to render it against. Exported as a read-only type: it is not a seam,
 * and nothing may route through it directly — `clientOverrideFor` is the only
 * thing that routes, because it is the only thing that consults the active tier.
 */
export const SELF_DEPLOYED_CLIENT_BY_ROLE: Readonly<Partial<Record<BamlRole, string>>> = {
  controller: 'LargeQwen', // LoopController + ActorController
  critic: 'LargeQwen',
  compactExecution: 'LargeQwen', // Synthesize
  router: 'LargeQwen',
  // THE COMPOSITE CONSEQUENCE OF THIS ONE LINE, stated whole because each piece
  // is individually mild and the set is not. This is the authoritative
  // statement; `AGENTS.md`, `evals/client.ts` and `createPlannerAdapter` point
  // here rather than restating it.
  //
  //  1. `PlannerAnthropic`'s documented justification is "thinking left ON —
  //     the reasoning IS the deliverable". `LargeQwen` declares
  //     `chat_template_kwargs { enable_thinking false }`, so on this tier that
  //     justification does not hold: the planner reasons without a thinking
  //     budget, in the same tokens as its output.
  //  2. Its output ceiling drops EIGHTFOLD — `AnthropicSonnet5`'s 32 768 to
  //     `LargeQwen`'s 4 096 (the F2 timeout derivation on PR #279) — on
  //     the role whose output is longest, over the largest tool catalog in the
  //     repo (~134 tools in the preview deployment).
  //  3. Cap-hits are detected (`LargeQwen` is in `CLIENT_MAX_OUTPUT_TOKENS`, so
  //     `planParseRetry` fires), but the recovery is ONE retry of the same
  //     prompt with guidance appended. A plan that truncated once on a halved
  //     ceiling truncates again, and then the adapter throws.
  //  4. `patterns/planner.server.ts` catches that throw, records an `error`
  //     event and CLEARS `scope.data.plan`, so the chain runs unplanned. The
  //     user gets a normal-looking answer from an executor that re-derives its
  //     approach every turn — the exact behaviour the planner exists to
  //     replace. Visible in the observability panel, invisible in the chat.
  //  5. It has no `getContextWindow(resolveClientForRole('planner'))` trim, so
  //     its INPUT is unbudgeted against the 131 072 ceiling — and it is the
  //     role where that bites, because the tool catalog IS its prompt. (It is
  //     not the only untrimmed role: `critic` has no trim either and the screen
  //     bounds itself by characters instead. Both take bounded inputs; the
  //     planner's grows with the gateway's tool count.) Headroom is real today
  //     — that catalog is tens of thousands of tokens, not 131k — and nothing
  //     holds it.
  //
  // Net: on this tier the planner degrades to "unplanned, quietly" rather than
  // to a visible failure, and until the eval suite's `planner-plan-shape`
  // scenario is run against a client, nothing measures 1–3. That scenario
  // exists precisely so this stops being four flags in four files.
  planner: 'LargeQwen',
  // THE ONE ROLE ON THIS TIER THAT IS NOT THE 27B. Owner decision 2026-08-26,
  // and the composite consequence stated whole in the style of `planner:` above,
  // because three of the four pieces are improvements and the fourth is not.
  //
  //  1. LATENCY, which is why it moved. Six short high-frequency functions —
  //     per-result and batched summaries, run titles, intent compaction, the
  //     retriever's query rewrite, the citation picker — were queueing behind a
  //     single-replica scale-to-zero 27B. A turn with four tool results is four
  //     more calls into that queue, where concurrency is queueing rather than
  //     scaling (measured 2026-08-25, `smoke-large-load.ts`).
  //  2. The POSTURE is unchanged, which is the only reason this is allowed at
  //     all: `SMALL_LLM_BASE_URL` is infrastructure the company runs, so the
  //     2026-08-26 rule — no call made under the private tier may be sent to any
  //     public AI provider — still holds, and it holds for the role that carries
  //     the most sensitive payload of the twelve (`describe` is handed tool
  //     results VERBATIM: mail bodies, calendar entries, file contents, SD-10).
  //  3. The OUTPUT CEILING drops 16 384 → 2 048 and the window 131 072 → 32 768.
  //     Both are already in `CLIENT_MAX_OUTPUT_TOKENS` / `MODEL_CONTEXT_WINDOWS`,
  //     so `resolveClientForRole('describe')` re-budgets automatically — which is
  //     the whole reason that mirror reports the override. The visible effect is
  //     `maxBatchItems()` returning 5 instead of 8, i.e. MORE describe calls per
  //     turn, each far cheaper and none of them on the queue in (1).
  //  4. COST is time-priced on metered infrastructure (owner decision
  //     2026-10-13): SMALL_LLM_EUR_PER_HOUR (default €1.07418/h) times measured
  //     per-attempt duration. Missing duration reads as unknown; measured
  //     calls carry the same floor marker as the larger GPU. Attribution
  //     follows SmallQwen, never the endpoint URL.
  //
  // If `SMALL_LLM_BASE_URL` is unset the tier is REFUSED, not descaled — see
  // `assertPrivateTierConfigured` in lib/inference/config.server.ts.
  describe: 'SmallQwen', // the eight summarization functions
  // The composite consequence of THIS line, in the style the `planner:` entry
  // above sets: the screen now inherits the scale-to-zero LATENCY profile as
  // well as the routing. A guarded tool result can wait a 146s cold start — or
  // the client's 180s `request_timeout_ms`, or the platform's 55s 504 — before
  // `withInjectionGuard`'s fail-open gives up and records `screen unavailable:`
  // (`patterns/withInjectionGuard.server.ts`). The degradation IS emitted, so SD-4's
  // "recorded rather than hidden" still holds and the guard's own regex layer is
  // untouched by it; what the tier buys back is that no such payload leaves the
  // box. Blast radius is zero today because no agent enables the LLM screen.
  screen: 'LargeQwen', // ScreenUntrustedContent — owner decision 2026-08-26, above
  // Private systemone URL; never the public endpoint or its key.
  decide: 'PrivateSystemOne',
  // The org-knowledge draft loop on the 27B, the controller's client (FRONT,
  // 2026-11-04, LD-23 in `docs/plan/org-knowledge-hook.md`). It started on the
  // 4B; the first live private-tier run proposed nothing on any positive row:
  // the 4B wrote malformed `tool_args`, and replied in prose with the verdict
  // trailing outside the envelope. A read-only tool loop with a structured
  // answer is controller work. It stays its own line, so moving it is never a
  // side effect of moving `controller` or `describe`. Through this entry the
  // loop is budgeted at the 27B's window and output cap, priced by time at
  // `LARGE_LLM_EUR_PER_HOUR`, and takes the 27B's route twin under
  // `LARGE_LLM_ROUTE=openrouter`. It does not follow `controller` onto a
  // thinking twin: `PRIVATE_REASONING_ROLES` names patterns, not this role.
  orgDraft: 'LargeQwen',
}

/** The only functions designated to consume each trace-exposing leaf (#637).
 * Both leaves serve the same three twins — the reasoning setting is
 * provider-independent, so the twin FUNCTION is one and the leaf is chosen by
 * the route (`LargeQwenThink` on the vLLM/modal route, `LargeQwenThinkOR` on
 * the OpenRouter route). */
export const THINKING_FUNCTIONS_BY_CLIENT: Readonly<Record<string, readonly string[]>> = {
  LargeQwenThink: ['PlannerThinking', 'ControllerThinking', 'CriticThinking'],
  LargeQwenThinkOR: ['PlannerThinking', 'ControllerThinking', 'CriticThinking'],
}

/** Trace-exposing leaves, never chains: mode is verified against the collector's
 * selected client, not inferred from the intended tier (#625 G19). */
export const THINKING_CLIENTS: ReadonlySet<string> = new Set(
  Object.keys(THINKING_FUNCTIONS_BY_CLIENT),
)

/** The roles whose patterns reasoning is CONFIGURED for — now derived from
 * `PRIVATE_REASONING_ROLES` (see `reasoning-roles.server.ts`), no longer a
 * hardcoded `{ planner }`. Unset, the set is EMPTY and nothing thinks: the
 * unset posture is the pre-reasoning wire, byte-identical. A pattern that is
 * named in the setting without a twin never reaches this set — the parse
 * refuses it at module load instead. The pattern vocabulary coincides with
 * `BamlRole` for exactly the three patterns that can appear here.
 *
 * The `screen` role exists so moving the injection screen is always a
 * DELIBERATE line (SA-M5); the same logic now applies here — reasoning for
 * `screen` is refused until a `ScreenUntrustedContent` twin exists, never
 * silently routed onto a thinking leaf with the describe functions.
 *
 * A FUNCTION, not the constant it replaced: the configured set is read per
 * call (like the tier and the route), so the guard and the routing can never
 * disagree about what the setting says, and a test can flip the env without
 * resetting modules. The empty set (unset) is the pre-reasoning posture. */
export function THINKING_ROLES(): ReadonlySet<BamlRole> {
  return new Set([...configuredReasoningPatterns()] as BamlRole[])
}

function assertThinkingOverride(role: BamlRole, bag: BamlClientOverride): void {
  // Routing overrides must never replace implementation-owned accounting.
  if ('collector' in bag) {
    throw new Error('Client override must not carry a collector; the adapter owns accounting')
  }
  if (
    THINKING_CLIENTS.has(bag.client) &&
    (!THINKING_ROLES().has(role) || activeInferenceTier() !== 'self_deployed')
  ) {
    throw new Error(
      `Thinking client '${bag.client}' requires the '${role}' pattern to be reasoning-configured ` +
        `(${PRIVATE_REASONING_ROLES_ENV}) on the private tier`,
    )
  }
}

/** Includes dormant thinking leaves without changing the tier's routing map. */
export const PRIVATE_TIER_CLIENTS: ReadonlySet<string> = new Set([
  ...Object.values(SELF_DEPLOYED_CLIENT_BY_ROLE).filter((c): c is string => c !== undefined),
  ...THINKING_CLIENTS,
  // The OpenRouter-route twin of `LargeQwen`. Its thinking counterpart is
  // already here through `THINKING_CLIENTS`; the non-thinking twin must be
  // named, or a route-switched controller call would attribute to Anthropic.
  'LargeQwenOR',
])

/**
 * The BAML functions behind each role the map above re-points.
 *
 * It exists so a consumer can ask "is THIS call one a tier decision moves?" —
 * the header's rolling latency compares the two tiers, and a window that also
 * held the roles running on Anthropic in *both* switch positions would compare
 * different role mixes rather than two models (`metrics/call-latency.server.ts`).
 *
 * Roles the switch never moves would be deliberately ABSENT rather than listed
 * as unmoved — nothing derived from this needs them — and as of the 2026-08-26
 * screen decision there are NONE: every role is here, so the derived set below
 * is every BAML function in the repo and the filter it feeds currently excludes
 * nothing. That is honest rather than redundant. The mechanism stays because it
 * is derived: pull a role back out of `SELF_DEPLOYED_CLIENT_BY_ROLE` and the filter
 * starts excluding again with no second edit. The key set is pinned equal to
 * `SELF_DEPLOYED_CLIENT_BY_ROLE`'s by `clients-self-deployed.test.ts`, so a role added there
 * without its functions here fails CI instead of quietly dropping out of the
 * comparison.
 *
 * The `describe` list IS the second copy of a list whose canonical home is the
 * `DescribeAnthropic` block in `baml_src/anthropic-only.baml`, and there is no
 * way around that once the role moves: this file needs the function NAMES and
 * BAML has no export of them. `clients-self-deployed.test.ts` reads the eight `client
 * DescribeAnthropic` declarations out of `baml_src/` and pins them equal to
 * this array, which is what stops the copy drifting — and, more to the point,
 * what fails if a seventh describe function is added and forgotten here, since
 * that function would otherwise run on Anthropic through a turn the user asked
 * to keep on the box.
 */
export const SWITCHED_FUNCTIONS_BY_ROLE: Partial<Record<BamlRole, readonly string[]>> = {
  // `ControllerThinking` is the reasoning twin of `LoopController` — selected
  // only when the `controller` pattern is reasoning-configured AND the tier is
  // self_deployed. `ActorController` has no twin: enabling the `actor` pattern
  // refuses at parse time until its own twin exists.
  controller: ['LoopController', 'ActorController', 'ControllerThinking'],
  critic: ['Critic', 'CriticThinking'],
  compactExecution: ['Synthesize'],
  router: ['Router'],
  planner: ['Planner', 'PlannerThinking'],
  describe: [
    'ResultDescribe',
    'ResultDescribeBatch',
    'GenerateConversationTitle',
    'CompactIntent',
    'RetrieveQuery',
    'ReferenceSelector',
    'ExtractMemory',
    'CompactMemories',
  ],
  screen: ['ScreenUntrustedContent'],
  decide: ['Decide'],
  // The same function as `controller`'s, under its own role: a function may be
  // listed by more than one role, and the private-only check accepts the
  // private client of any role that lists it.
  orgDraft: ['LoopController'],
}

/**
 * BAML function names a tier decision re-points, and therefore the only calls
 * whose duration means the same thing in both switch positions.
 *
 * Derived from `SELF_DEPLOYED_CLIENT_BY_ROLE` — the authority on what moves — rather
 * than written out again, and independent of whether the flag or a scope is on:
 * the two windows have to hold the same role mix in every position, or neither
 * figure is comparable with the other.
 *
 * It followed the 2026-08-26 widening automatically, and the CONSEQUENCE did
 * not: the set went from four heavy functions to twelve, nine of which are
 * short cheap calls, so the median it filters for dropped — the same route,
 * measured over a different mix. The comparison it protects still holds
 * (everything in here moves with the switch, in both positions), and the
 * number beside the switch now answers "what does a model call on this tier
 * cost" over the whole moved mix rather than over the controller alone. The
 * header copy says "model call", which is what makes that readable.
 *
 * The screen decision later the same day made it ALL THIRTEEN, so the filter
 * this feeds now admits every call the app makes and the window is simply
 * "recent model calls per tier". Nothing about that is a change of meaning —
 * the invariant was always "the same role mix in both positions", and the
 * whole mix satisfies it trivially. It stops being trivial the moment a role
 * is pulled back out, which is why the filter stays.
 *
 * WHAT DID CHANGE THE MEANING is the describe flip: the private tier's window
 * now blends TWO models, and by call count the fast one dominates (six describe
 * functions on a 4B against six heavy ones on the 27B, and a turn makes more
 * describe calls than controller calls). So the private-tier median answers
 * "what does a model call on this tier cost" — which is what the header copy
 * says — and NOT "how fast is the self-hosted box". Those were the same number
 * until 2026-08-26 and are not any more. The invariant this set protects is
 * untouched: both positions still hold the same thirteen functions, so the two
 * medians still compare like with like.
 */
export const TIER_SWITCHED_FUNCTIONS: ReadonlySet<string> = new Set(
  (Object.keys(SELF_DEPLOYED_CLIENT_BY_ROLE) as BamlRole[]).flatMap(
    (role) => SWITCHED_FUNCTIONS_BY_ROLE[role] ?? [],
  ),
)

/**
 * `{ client: 'LargeQwen' }` for a self-deployed role while the active tier is
 * `'self_deployed'` (the run frame's `inference.tier`, or the host policy's default tier when
 * the frame names none), otherwise `undefined` — letting the BAML function fall
 * through to the Anthropic chain it declares. A per-run `clientOverride` in the
 * frame's generic inference slot pre-empts both.
 *
 * Read at CALL time, not at frame open, which is what makes one turn's tier
 * cover every adapter inside it without threading a parameter anywhere.
 *
 * Spread the result into the BAML call's options bag, and branch on whether
 * the bag ended up empty rather than on `collector`:
 *
 *   const opts = { ...clientOverrideFor('controller'), ...(collector ? { collector } : {}) }
 *   const hasOpts = Object.keys(opts).length > 0
 *
 * The generated BAML functions take their arguments POSITIONALLY, so passing
 * an empty `{}` where the old code passed nothing is not equivalent — hence
 * the branch (#154).
 */
export function clientOverrideFor(
  role: BamlRole,
  variant?: 'actor',
): BamlClientOverride | undefined {
  // THE COMPOSITION RULE, stated where it is enforced (pinned — see the
  // module's own test): the consumer's client wins over the built-in tier for
  // a role the consumer maps; everything else falls through unchanged. A
  // mapped role returns BEFORE the self_deployed path, so the consumer's registry and
  // primary ride the options bag and the private-call hook below does not fire
  // — the consumer's client is not the private tier and owes nobody a wake.
  //
  // TWO LAYERS, most specific first (#374). The run frame's generic
  // `inference.clientOverride` slot is the PER-RUN form of the same plug: a
  // host that wants one run on its own model puts the function in that run's
  // frame instead of registering it process-wide. It is checked first for the
  // ordinary reason — a scope that names one run cannot be overruled by a
  // setting that names all of them — and the frame's slot is typed generically
  // because core must carry no provider vocabulary, so this is the boundary
  // where the bag becomes this package's own shape.
  const perRun = currentRunFrame()?.inference?.clientOverride?.(role) as
    BamlClientOverride | undefined
  if (perRun) {
    assertEuClient(role, perRun)
    assertPrivateClient(role, perRun)
    assertThinkingOverride(role, perRun)
    return perRun
  }

  const consumerBag = consumerClients?.(role)
  if (consumerBag) {
    assertEuClient(role, consumerBag)
    assertPrivateClient(role, consumerBag)
    assertThinkingOverride(role, consumerBag)
    return consumerBag
  }

  if (bedrockEuEnabled() && activeInferenceTier() === 'anthropic') {
    assertAnthropicTransportConfigured()
    return { client: variant === 'actor' ? 'ActorBedrockEu' : BEDROCK_EU_CLIENT_BY_ROLE[role] }
  }
  const client = selfDeployedClientFor(role)
  if (!client) return undefined
  // A bag naming a private-tier client is a call about to take the override —
  // #274 wrote this hook when the `router` still answered on Anthropic, so the
  // first bag of a turn belonged to the controller; the 2026-08-26 widening put
  // the router on the tier and the notice moved one call earlier. That was free
  // because the hook is on the SEAM rather than on a role or a position in the
  // chain. The module announces WHICH client is about to be called; what that
  // MEANS (which one scales to zero and owes the user a countdown) is host
  // policy, so the filter lives in the host's registered `onPrivateCallStart`
  // (lib/inference/config.server.ts), not here.
  //
  // `resolveClientForRole` below deliberately does NOT come through here — it is
  // asked the same question for prompt budgeting, potentially more than once and
  // without a call following, and a notice fired from a budgeting lookup would
  // announce a wait nobody is paying either.
  notePrivateCallStart(client)
  return { client }
}

/** The self-deployed client for `role` while the active tier says so, with no side
 *  effect — the shared half of {@link clientOverrideFor} and
 *  {@link resolveClientForRole}, which differ only in whether asking counts as
 *  a call.
 *
 *  ROUTE- AND REASONING-AWARE since the reasoning-config slice. The map's
 *  `LargeQwen` value names the 27B whatever the route; what a call actually
 *  takes is resolved HERE, from two env-only switches that never consult each
 *  other's opposite:
 *  - `LARGE_LLM_ROUTE=openrouter` maps the 27B onto its declared OR twins
 *    (`LargeQwenOR`, or `LargeQwenThinkOR` when the role's pattern is
 *    reasoning-configured). The base URL is never sniffed.
 *  - `PRIVATE_REASONING_ROLES` (per pattern, provider-independent) maps the
 *    27B onto its THINK twin on either route — `LargeQwenThink` on the box,
 *    `LargeQwenThinkOR` on OpenRouter.
 *  The small box and the decision transport are never re-mapped: `SmallQwen`
 *  and `PrivateSystemOne` have no route twins and no reasoning twins. */
function selfDeployedClientFor(role: BamlRole): string | undefined {
  if (activeInferenceTier() !== 'self_deployed') return undefined
  const base = SELF_DEPLOYED_CLIENT_BY_ROLE[role]
  if (!base) return undefined
  return largeClientForRole(base, reasoningEnabledFor(role as ReasoningPattern))
}

/** The route-scoped client a 27B map value resolves to. `thinking` selects the
 *  THINK twin when the route has one; anything that is not the 27B passes
 *  through unchanged. Pure — the tier and reasoning checks live with the
 *  callers. */
function largeClientForRole(base: string, thinking: boolean): string {
  if (base !== 'LargeQwen') return base
  if (largeOnOpenRouter()) return thinking ? 'LargeQwenThinkOR' : 'LargeQwenOR'
  return thinking ? 'LargeQwenThink' : base
}

/** The route-resolved NON-thinking private-tier client for `role` — what a
 *  reasoning twin's one corrective retry takes so it stays on the SAME box
 *  and route as the attempt it replaces (the planner's retry rule, now
 *  route-aware: `LargeQwenOR` on the OpenRouter route, `LargeQwen` on the
 *  box). Never the Anthropic default, never the other route. */
export function selfDeployedNonThinkingClientFor(role: BamlRole): string | undefined {
  if (activeInferenceTier() !== 'self_deployed') return undefined
  const base = SELF_DEPLOYED_CLIENT_BY_ROLE[role]
  if (!base) return undefined
  return largeClientForRole(base, false)
}

/**
 * The client BAML uses for `role`. Patterns look up the real model's context
 * window for prompt trimming through this (`getContextWindow(resolveClientForRole(role))`)
 * and `compactBulkData` sizes its batches off the matching output cap, rather
 * than hardcoding a chain name that can silently miss `MODEL_CONTEXT_WINDOWS`
 * and default to 16K.
 *
 * It reports the OVERRIDE when one is active, so a self-deployed role trims
 * against LargeQwen's 131K window instead of Anthropic's 200K — over-trimming
 * costs context, under-trimming costs the whole call.
 */
export function resolveClientForRole(role: BamlRole): string {
  // Same composition as `clientOverrideFor`, and for the same reason: this
  // function's docstring promises "the client BAML uses for `role`", so a
  // mapped role must report the consumer's client — budgeting against a chain
  // no call reaches is the silent mis-budget this file already warns about.
  // A consumer client name is unknown to the host-fed tables until the host
  // adds it, which falls back SAFELY: a 16 384 window and the fixed batch
  // ceiling (over-trimming, never overflowing) — see the consumer module's
  // header.
  //
  // THE PER-RUN SLOT COMES FIRST, exactly as in `clientOverrideFor` (#418 T3
  // review, finding 1). This function used to skip it, so the two disagreed
  // whenever a host put a per-run `inference.clientOverride` in the run frame:
  // the call went to the plugged client while the name reported — and every
  // budget and, for `decide`, the TRANSPORT choice derived from it — still named
  // the tier's. Two resolvers for one question is the defect; this one now
  // answers it the same way the router of the actual call does.
  const perRun = currentRunFrame()?.inference?.clientOverride?.(role) as
    BamlClientOverride | undefined
  const bag = perRun ?? consumerClients?.(role)
  if (bag) {
    assertEuClient(role, bag)
    assertPrivateClient(role, bag)
    assertThinkingOverride(role, bag)
    return bag.client
  }
  if (bedrockEuEnabled() && activeInferenceTier() === 'anthropic') {
    assertAnthropicTransportConfigured()
    return BEDROCK_EU_CLIENT_BY_ROLE[role]
  }
  return selfDeployedClientFor(role) ?? CLIENT_BY_ROLE[role]
}

/**
 * Context window (tokens) for a BAML client name. Falls back to 16K if the
 * client is unknown. MOVED here from `token-budget.server.ts` in Lane A5:
 * it reads the host-fed `contextWindows` table (see `configureModelTables` —
 * the VALUES live host-side beside `baml_src/` per SA-C2), beside
 * `resolveClientForRole` (which names the client) — the pattern layer no
 * longer touches the table.
 */
export function getContextWindow(clientName?: string): number {
  if (clientName && modelTables.contextWindows[clientName]) {
    return modelTables.contextWindows[clientName]
  }
  return 16_384
}

/**
 * The context window and output cap of the model the call for `role` will
 * ACTUALLY take (#225 Lane A5) — the budgets the five core trim/batch sites
 * spend against.
 *
 * PER CALL, not per construction: a tier decision is a slot of the run frame,
 * so a value captured at pattern-construction time would budget a self_deployed-tier
 * turn against the wrong model. `resolveClientForRole` reads the frame that is
 * open at the moment of the call — which is why the patterns
 * ask the seam (`controller.limits()`) immediately before dispatching, and
 * why the adapter implementations answer through THIS function rather than
 * caching a number.
 *
 * Floor vs leaf (do not conflate): `maxOutputTokens` is the CHAIN FLOOR —
 * `CLIENT_MAX_OUTPUT_TOKENS` keys the resolved chain name to its weakest
 * leaf's cap — and it budgets (`maxBatchItems`, SA-M6). The LEAF cap is a
 * different lookup by a different key (`llmCall.clientName`) and is what
 * `hitOutputCap` stamping uses (Lane A3, untouched here). Conflating the two
 * silently resizes describe batches on the Anthropic tier.
 */
export function limitsFor(role: BamlRole): ModelLimits {
  const client = resolveClientForRole(role)
  return {
    contextWindow: getContextWindow(client),
    maxOutputTokens: modelTables.maxOutputTokens[client],
  }
}

/** Enforce host restrictions before BAML can construct a provider request.
 * Registries and per-call env can redefine a trusted client, so are refused.
 * The generated client's own options remain owned by the host (hermetic fakes).
 */
function assertPrivateClient(role: BamlRole, options: unknown): void {
  if (!privateInferenceOnly() && !(bedrockEuEnabled() && activeInferenceTier() === 'self_deployed'))
    return
  activeInferenceTier() // also enforces reachability under this restriction
  const bag = options as Record<string, unknown> | undefined
  const client = bag?.client
  // The allowed name is the ROUTE-RESOLVED private client for the role — the
  // map value, or the OR/thinking twin the route and reasoning switches
  // resolve it to — OR the route-resolved NON-thinking twin, which is what a
  // reasoning twin's one corrective retry names (and what keeps that retry
  // lawful under a private-only deployment). A thinking twin is allowed
  // exactly when the role's pattern is reasoning-configured, because that is
  // the only case `selfDeployedClientFor` names one; a registry or env bag is
  // still refused outright, so a private-only deployment can never reach a
  // public provider through a consumer layer.
  const resolved = selfDeployedClientFor(role)
  const retryFallback = selfDeployedNonThinkingClientFor(role)
  if (
    !bag ||
    (client !== resolved && client !== retryFallback) ||
    'clientRegistry' in bag ||
    'env' in bag
  ) {
    throw new Error(
      `Private-only inference: ${role} requires its built-in private client; public or unverified overrides are refused before any request.`,
    )
  }
}

/** EU mode accepts only its fixed native clients, never registries or per-call env. */
function assertEuClient(role: BamlRole, options: unknown): void {
  if (!bedrockEuEnabled() || activeInferenceTier() !== 'anthropic') return
  assertAnthropicTransportConfigured()
  const bag = options as Record<string, unknown> | undefined
  if (
    !bag ||
    'env' in bag ||
    'clientRegistry' in bag ||
    (bag.client !== BEDROCK_EU_CLIENT_BY_ROLE[role] &&
      !(role === 'controller' && bag.client === 'ActorBedrockEu'))
  ) {
    throw new Error(
      'EU Anthropic transport refuses missing, public or unverified client overrides before any request.',
    )
  }
}

export function restrictedBamlTransport(): boolean {
  return privateInferenceOnly() || bedrockEuEnabled()
}

/** Also guards missing/shifted options at the generated-client boundary. */
export function assertBamlCallAllowed(name: string, options: unknown): void {
  if (!restrictedBamlTransport()) return
  // EVERY role that lists the function, read off the map (never a hard-coded
  // set): `LoopController` is reached under `controller` and under `orgDraft`,
  // so a call is allowed when its bag names the private client of ANY of them.
  // Each candidate goes through `assertPrivateClient` unchanged, so a public
  // client, a registry or env bag, or a private client that no listing role
  // resolves to is still refused before any request.
  const roles = (Object.keys(SWITCHED_FUNCTIONS_BY_ROLE) as BamlRole[]).filter((r) =>
    SWITCHED_FUNCTIONS_BY_ROLE[r]?.includes(name),
  )
  if (roles.length === 0)
    throw new Error(
      `Restricted inference: unrecognised BAML function ${name}; no request was made.`,
    )
  let refusal: unknown
  for (const role of roles) {
    try {
      assertEuClient(role, options)
      assertPrivateClient(role, options)
      return
    } catch (err) {
      refusal = err
    }
  }
  throw refusal
}
