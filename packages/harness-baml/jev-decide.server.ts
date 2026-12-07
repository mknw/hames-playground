/** Systemone transport — server only. One request carries every typed question.
 * The resolved client selects the tier's URL and key. No cross-provider retry.
 * Public calls use reported cost; private calls use measured metered-box time.
 */
import { assertServerOnImport } from '@hames-ai/harness-patterns/assert.server'
import {
  redactEuCredentials,
  bedrockEuEnabled,
  euDecisionsConfig,
  EU_SYSTEMONE_CLIENT,
} from './anthropic-transport.server'
import { notifyLlmUsage } from '@hames-ai/harness-patterns/llm-usage-observer.server'
import {
  LLMCallError,
  MAX_SCORE_LEVELS,
  type AnyDecisionSpec,
  type DecideAllFn,
  type MixedDecisionSet,
  type DecisionLabelsFor,
  type DecideFn,
  type DecideInput,
  type DecideResult,
  type EventMetrics,
  type LLMCallRecord,
} from '@hames-ai/harness-patterns/types'
import {
  activeCostPricing,
  activeCostRates,
  activeInferenceTier,
  limitsFor,
  resolveClientForRole,
} from './clients.server'

assertServerOnImport()

/** The BAML-less client the Anthropic tier's `decide` role resolves to. */
export const JEV_CLIENT_NAME = 'JevDecide'
export const PRIVATE_SYSTEMONE_CLIENT_NAME = 'PrivateSystemOne'

export const JEV_MODEL = 'typesafe/jev-1.13'
export const TYPESAFE_JEV_MODEL = 'jev-1.13.0'

/** TypeSafe's direct endpoint, gated until the owner confirms the account's ZDR terms. */
export const JEV_DEFAULT_URL = 'https://api.typesafe.ai/v1/systemone'

/** Owner gate (#545 D): set true in its own PR once the account's ZDR terms are confirmed. */
const TYPESAFE_DEFAULT_CONFIRMED = false

/** The endpoint the transport uses: the configured URL, else the gated default ('' = none).  */
export const configuredDecisionsUrl = (): string =>
  process.env.JEV_DECISIONS_URL || (TYPESAFE_DEFAULT_CONFIRMED ? JEV_DEFAULT_URL : '')

/** The model id a request to `hostname` carries;  */
export const jevModelFor = (hostname: string): string =>
  hostname === 'api.typesafe.ai' ? TYPESAFE_JEV_MODEL : JEV_MODEL

/** OpenRouter's provider preferences for this traffic: route only to endpoints with
 *  a zero-data-retention policy, and to none that may collect data. Applied
 *  whenever the configured endpoint is OpenRouter (O1, #418). */
export const OPENROUTER_PRIVACY_PREFERENCES = { zdr: true, data_collection: 'deny' } as const

/** The decision transport's OWN key (O2): never the embedding provider's
 *  `OPENROUTER_API_KEY`, and no fallback to it — a silent fallback would couple
 *  spend limits and rotation across two purposes. */
export const JEV_KEY_ENV = 'JEV_DECISIONS_API_KEY'

/** Bounds one request. Not derived from a measurement: the docs publish no
 *  latency, and an unbounded `fetch` has no timeout at all. */
const JEV_TIMEOUT_MS = 30_000

/** How far a field's probabilities may sit from summing to 1 before the answer
 *  is refused. Accepted probabilities pass through unchanged. */
const JEV_MASS_TOLERANCE = 0.01

const JEV_DECISION_TYPES = Object.freeze(['choice', 'score', 'noul'] as const)

interface JevAnswer {
  readonly type?: unknown
  readonly score?: unknown
  readonly noul?: unknown
  readonly choice?: unknown
  readonly confidence?: unknown
  readonly probabilities?: unknown
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

export interface JevTransportOptions {
  /** Injection seam for tests; defaults to the global `fetch`. */
  readonly fetch?: typeof fetch
  /** The preferences sent to an OpenRouter endpoint. Defaults to
   *  `OPENROUTER_PRIVACY_PREFERENCES`; the transport verifies the body it is about to
   *  send still carries zdr and a denied data collection and refuses otherwise. */
  readonly openRouterPreferences?: Record<string, unknown>
}

/** O4: only `https:` or a loopback host may receive the bearer key. Decided on the
 *  PARSED URL, never a string prefix, so `http://127.0.0.1.evil.example` (a public
 *  host) and `http://127.0.0.1@evil.example` (userinfo) are not mistaken for
 *  loopback. Credentials in the URL are refused outright. Returns the parsed URL,
 *  or the reason it was refused. */
export function parseDecisionsUrl(raw: string): URL | string {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return 'it is not a valid URL'
  }
  if (url.username || url.password) return 'it carries credentials'
  // A trailing dot names the same host to DNS and TLS but not to a string
  // comparison: `openrouter.ai.` would otherwise skip the O1 preferences.
  if (url.hostname.endsWith('.')) return 'its host ends in a dot'
  if (url.protocol === 'https:') return url
  const host = url.hostname
  const loopback =
    url.protocol === 'http:' &&
    (host === 'localhost' || host === '[::1]' || /^127(\.\d{1,3}){3}$/.test(host))
  return loopback ? url : 'it is neither https: nor a loopback host'
}

const isOpenRouterHost = (host: string) =>
  host === 'openrouter.ai' || host.endsWith('.openrouter.ai')

/** Step accounting for one response. `costEur` is the provider-reported USD
 *  converted at the static rate; absent when the provider reported none, which
 *  renders as unknown rather than free. */
function metricsFor(
  usage: { input_tokens: number; output_tokens: number; cost?: number } | undefined,
  clientName: string,
  durationMs: number,
): EventMetrics | undefined {
  if (!usage && clientName !== PRIVATE_SYSTEMONE_CLIENT_NAME) return undefined
  const tokens = {
    inputUncachedTokens: usage?.input_tokens ?? 0,
    inputCacheReadTokens: 0,
    inputCacheWriteTokens: 0,
    outputTokens: usage?.output_tokens ?? 0,
  }
  const est = activeCostPricing().estimate(tokens, clientName, {
    durationMs,
    eurPerHour: activeCostPricing().timePricedClients?.[clientName]?.(),
    providerCostUsd: usage?.cost,
    eurPerUsd: activeCostRates().eurPerUsd(),
  })
  return {
    ...tokens,
    attempts: 1,
    ...(est ? { costEur: est.costEur, noCacheEur: est.noCacheEur, basis: est.basis } : {}),
  }
}

/**
 * The Jev transport. `decideAll` is the one-request entry; `decide` is the
 * same thing for a single spec.
 */
export function createJevTransport(options: JevTransportOptions = {}): {
  decideAll: DecideAllFn
  decide: DecideFn
} {
  // `signal` is `DecideInput.signal`, reaching the fetch below: a caller's own
  // deadline aborts the request rather than only the wait for it.
  const request = async <S extends Record<string, AnyDecisionSpec>>(
    input: {
      readonly spec: MixedDecisionSet<S>
      readonly state: string
    },
    signal?: AbortSignal,
  ) => {
    const startTime = Date.now()
    const { spec, state } = input
    const names = Object.keys(spec.fields) as Array<keyof S & string>
    const variables: Record<string, unknown> = { state, key: spec.key }
    const clientName = resolveClientForRole('decide')
    const privateTier = activeInferenceTier() === 'self_deployed'
    const privateClient = clientName === PRIVATE_SYSTEMONE_CLIENT_NAME
    const euClient = !privateTier && bedrockEuEnabled() && clientName === EU_SYSTEMONE_CLIENT
    let requested = false
    function jevFailure(
      message: string,
      variables: Record<string, unknown>,
      startTime: number,
      extra?: Partial<LLMCallRecord>,
      cause?: unknown,
    ): LLMCallError {
      const durationMs = Date.now() - startTime
      const metrics =
        privateClient && requested ? metricsFor(undefined, clientName, durationMs) : undefined
      if (metrics)
        notifyLlmUsage({
          functionName: 'Decide',
          decisionKey: spec.key,
          clientName,
          durationMs,
          metrics,
        })
      return redactEuCredentials(
        new LLMCallError(
          message,
          {
            functionName: 'Decide',
            variables,
            clientName,
            durationMs,
            ...(metrics && { metrics }),
            // Jev generates no text: there is no cap to have hit.
            hitOutputCap: false,
            ...extra,
          },
          cause,
        ),
      )
    }

    // The tier lock is `privateTier` checked against the client's name: a private
    // run must resolve to its own client, any other to Jev, before any URL/key is
    // read. An unrecognised frame tier is the private tier, refused
    // upstream by `activeInferenceTier()` above when that tier is unreachable, so
    // no separate Anthropic check is needed.
    if (
      (privateTier && !privateClient) ||
      (!privateTier && (bedrockEuEnabled() ? !euClient : clientName !== JEV_CLIENT_NAME))
    ) {
      throw jevFailure(
        'Refusing systemone client for this inference tier; no request was made.',
        variables,
        startTime,
      )
    }

    // Only the permitted tier may inspect rubric descriptions or build questions.
    variables.fields = Object.fromEntries(
      names.map((n) => {
        const f = spec.fields[n]
        return [
          n,
          {
            question: f.question,
            ...(f.type === 'score'
              ? { levels: f.levels }
              : f.type === 'noul'
                ? { criteria: f.criteria }
                : { labels: f.labels }),
          },
        ]
      }),
    )
    const questionFor = (field: AnyDecisionSpec) => {
      switch (field.type) {
        case undefined:
        case 'choice':
          return {
            type: 'choice',
            instructions: field.question,
            criteria: Object.fromEntries(field.labels.map((l) => [l.id, l.description])),
          }
        case 'score':
          if (field.levels.length < 2 || field.levels.length > MAX_SCORE_LEVELS) {
            throw jevFailure('Jev scores require 2..10 levels.', variables, startTime)
          }
          // https://docs.typesafe.ai/primitives/score — indices are array positions;
          // semantic level ids stay local and the provider's legend is ignored.
          return {
            type: 'score',
            instructions: field.question,
            criteria: field.levels.map((l) => l.description),
          }
        case 'noul':
          // https://docs.typesafe.ai/primitives/noul — criteria is optional.
          return {
            type: 'noul',
            instructions: field.question,
            ...(field.criteria && { criteria: field.criteria }),
          }
        default:
          throw new Error(`Unsupported decision type: ${String((field as AnyDecisionSpec).type)}`)
      }
    }

    const questions = Object.fromEntries(names.map((n) => [n, questionFor(spec.fields[n])]))

    // O4 — before the key is read: the bearer token goes only over https: or loopback.
    const euConfig = euClient ? euDecisionsConfig() : undefined
    const urlEnv = privateClient
      ? 'SMALL_LLM_DECISIONS_URL'
      : euClient
        ? 'ANTHROPIC_EU_DECISIONS_URL'
        : 'JEV_DECISIONS_URL'
    const configured = privateClient
      ? process.env.SMALL_LLM_DECISIONS_URL
      : (euConfig?.url ?? configuredDecisionsUrl())
    if (!configured) {
      throw jevFailure(
        `The systemone transport needs ${urlEnv} (there is no default endpoint); no request was made.`,
        variables,
        startTime,
      )
    }
    const endpoint = parseDecisionsUrl(configured)
    if (typeof endpoint === 'string') {
      throw jevFailure(
        `Refusing ${urlEnv}: ${endpoint}; no request was made.`,
        variables,
        startTime,
      )
    }

    if (privateClient && endpoint.pathname !== '/v1/systemone') {
      throw jevFailure(
        'SMALL_LLM_DECISIONS_URL must end in /v1/systemone; no request was made.',
        variables,
        startTime,
      )
    }
    if (
      privateClient &&
      (isOpenRouterHost(endpoint.hostname) || endpoint.hostname === 'api.typesafe.ai')
    ) {
      throw jevFailure(
        'Refusing SMALL_LLM_DECISIONS_URL: it names a public systemone provider; no request was made.',
        variables,
        startTime,
      )
    }
    const openRouter = isOpenRouterHost(endpoint.hostname)
    const typeSafe = endpoint.hostname === 'api.typesafe.ai'
    const provider = openRouter ? 'openrouter' : typeSafe ? 'typesafe' : undefined
    const body = {
      // The private shim ignores this compatibility id and serves its pinned model (#567).
      model: jevModelFor(endpoint.hostname),
      state,
      questions,
      // O1: on an OpenRouter endpoint, zero data retention and data collection denied.
      ...(openRouter && {
        provider: options.openRouterPreferences ?? OPENROUTER_PRIVACY_PREFERENCES,
      }),
    }
    const rawInput = JSON.stringify(body)

    // FAIL CLOSED: read the preferences back off the exact bytes about to be sent.
    if (openRouter) {
      const sent = (JSON.parse(rawInput) as { provider?: Record<string, unknown> }).provider
      if (sent?.zdr !== true || sent?.data_collection !== 'deny') {
        throw jevFailure(
          "Refusing the Jev decide transport: OpenRouter's zero-retention provider preferences " +
            'could not be applied; no request was made.',
          variables,
          startTime,
          { rawInput, provider },
        )
      }
    }

    // O2 — its own key; the embedding provider's is never read here.
    const keyEnv = privateClient
      ? 'SMALL_LLM_API_KEY'
      : euClient
        ? 'ANTHROPIC_EU_DECISIONS_API_KEY'
        : JEV_KEY_ENV
    const apiKey = euConfig?.apiKey ?? process.env[keyEnv]
    if (!apiKey) {
      throw jevFailure(
        `The Jev decide transport needs ${keyEnv}; no request was made.`,
        variables,
        startTime,
        { rawInput, provider },
      )
    }

    let status: number
    let text: string
    try {
      requested = true
      const res = await (options.fetch ?? fetch)(endpoint.href, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
        body: rawInput,
        signal: signal
          ? AbortSignal.any([signal, AbortSignal.timeout(JEV_TIMEOUT_MS)])
          : AbortSignal.timeout(JEV_TIMEOUT_MS),
        redirect: 'error',
      })
      status = res.status
      // Response bodies and fetch errors are untrusted: never persist an echoed key.
      text = redactEuCredentials((await res.text()).split(apiKey).join('[redacted]'))
    } catch (e) {
      throw jevFailure(
        `Jev request failed: ${(e instanceof Error ? e.message : String(e)).split(apiKey).join('[redacted]')}`,
        variables,
        startTime,
        { rawInput, provider },
      )
    }
    if (status < 200 || status >= 300) {
      throw jevFailure(`Jev answered HTTP ${status}: ${text.slice(0, 300)}`, variables, startTime, {
        rawInput,
        provider,
        rawOutput: text,
      })
    }

    let json: unknown
    try {
      json = JSON.parse(text)
    } catch (e) {
      throw jevFailure(
        'Jev answered a body that is not JSON.',
        variables,
        startTime,
        {
          rawInput,
          provider,
          rawOutput: text,
        },
        e,
      )
    }
    const answers = isRecord(json) && isRecord(json.answers) ? json.answers : undefined
    const u = isRecord(json) && isRecord(json.usage) ? json.usage : undefined
    const usage =
      u &&
      typeof u.input_tokens === 'number' &&
      (privateClient || euClient || typeof u.output_tokens === 'number')
        ? {
            input_tokens: u.input_tokens,
            output_tokens: typeof u.output_tokens === 'number' ? u.output_tokens : 0,
            ...(typeof u.cost === 'number' && Number.isFinite(u.cost) && u.cost >= 0
              ? { cost: u.cost }
              : {}),
          }
        : undefined
    const durationMs = Date.now() - startTime
    const metrics = metricsFor(usage, clientName, durationMs)
    // The request WAS answered and billed: account it even when the answer then
    // fails to parse, the same rule the BAML failure path follows.
    notifyLlmUsage({
      functionName: 'Decide',
      decisionKey: spec.key,
      clientName,
      metrics,
      durationMs,
    })

    const record: LLMCallRecord = redactEuCredentials({
      functionName: 'Decide',
      variables,
      rawInput,
      rawOutput: text,
      parsedOutput: answers,
      ...(usage && {
        usage: {
          inputTokens: usage?.input_tokens ?? 0,
          outputTokens: usage?.output_tokens ?? 0,
          cachedInputTokens: 0,
          totalTokens: usage.input_tokens + usage.output_tokens,
        },
      }),
      ...(metrics && { metrics }),
      durationMs,
      provider,
      clientName,
      hitOutputCap: false,
    })

    if (!answers) {
      throw new LLMCallError('Jev answered a body with no `answers`.', record)
    }
    const fields = {} as { [K in keyof S]: DecideResult<DecisionLabelsFor<S[K]>> }
    for (const n of names) {
      const a = answers[n] as JevAnswer | undefined
      const field = spec.fields[n]
      if (field.type === 'noul') {
        if (
          !isRecord(a) ||
          a.type !== 'noul' ||
          typeof a.noul !== 'number' ||
          !Number.isFinite(a.noul) ||
          a.noul < 0 ||
          a.noul > 1
        ) {
          throw new LLMCallError(`Jev answered no valid noul for field "${n}".`, record)
        }
        fields[n] = {
          probs: { true: a.noul, false: 1 - a.noul },
          method: 'jev',
          // Native noul probabilities are marked calibrated without a confidence field;
          // choice and score require that field for the marker.
          calibrated: true,
          llmCall: record,
        } as DecideResult<DecisionLabelsFor<S[typeof n]>>
        continue
      }
      const score = field.type === 'score'
      if (score && (!isRecord(a) || a.type !== 'score')) {
        throw new LLMCallError(`Jev answered no score for field "${n}".`, record)
      }
      const probsIn = isRecord(a) && isRecord(a.probabilities) ? a.probabilities : undefined
      if (!probsIn) {
        throw new LLMCallError(`Jev answered no probabilities for field "${n}".`, record)
      }
      const labels = score ? field.levels : field.labels
      const indices = labels.map((l, i) => (score ? String(i) : l.id))
      if (Object.keys(probsIn).some((k) => !indices.includes(k))) {
        throw new LLMCallError(
          `Jev answered a label outside the asked set for field "${n}".`,
          record,
        )
      }
      let sum = 0
      const raw = {} as Record<string, number>
      for (const [i, l] of labels.entries()) {
        const p = probsIn[indices[i]]
        if (typeof p !== 'number' || !Number.isFinite(p) || p < 0 || p > 1) {
          throw new LLMCallError(`Jev answered no valid probability for "${n}.${l.id}".`, record)
        }
        raw[l.id] = p
        sum += p
      }
      // Fail CLOSED: an answer that omits a label or whose mass is not ~1 must
      // not be renormalised into certainty: preserve the returned probabilities.
      if (Math.abs(sum - 1) > JEV_MASS_TOLERANCE) {
        throw new LLMCallError(
          `Jev's probabilities for field "${n}" sum to ${sum} over its labels, not 1.`,
          record,
        )
      }
      const probs = {} as Record<string, number>
      for (const l of labels) probs[l.id] = raw[l.id]
      if (score) {
        const expected = labels.reduce((s, l, i) => s + i * probs[l.id], 0)
        if (
          typeof a?.score !== 'number' ||
          !Number.isFinite(a.score) ||
          a.score < 0 ||
          a.score > labels.length - 1 ||
          Math.abs(a.score - expected) > 0.01 * (labels.length - 1) + 1e-9
        ) {
          throw new LLMCallError(`Jev score disagrees with probabilities for field "${n}".`, record)
        }
      }
      fields[n] = {
        probs,
        ...(typeof a?.confidence === 'number' && { confidence: a.confidence }),
        method: 'jev',
        // The response carries a confidence value: Jev's own calibration claim.
        calibrated: typeof (a as JevAnswer).confidence === 'number',
        llmCall: record,
      } as DecideResult<DecisionLabelsFor<S[typeof n]>>
    }
    return { fields }
  }

  const decideAll: DecideAllFn = async <S extends Record<string, AnyDecisionSpec>>(input: {
    readonly spec: MixedDecisionSet<S>
    readonly state: string
  }) => request(input)

  const decide: DecideFn = async <L extends string>(input: DecideInput<L>) => {
    if (!JEV_DECISION_TYPES.includes(input.spec.type ?? 'choice')) {
      throw new Error(`Unsupported decision type: ${String(input.spec.type)}`)
    }
    const r = await request(
      {
        spec: { key: input.spec.key, fields: { [input.spec.key]: input.spec } },
        state: input.state,
      },
      input.signal,
    )
    return r.fields[input.spec.key] as unknown as DecideResult<L>
  }

  const supported = {
    get: () => JEV_DECISION_TYPES,
  }
  Object.defineProperty(decide, 'supportedTypes', supported)
  Object.defineProperty(decideAll, 'supportedTypes', supported)
  // The state cap of the model behind the resolved client (Jev's documented
  // 32k tokens, in `MODEL_CONTEXT_WINDOWS`), read per call like every role.
  decideAll.limits = () => limitsFor('decide')
  decide.limits = () => limitsFor('decide')
  return { decideAll, decide }
}
