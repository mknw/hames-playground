# Optional Anthropic transport

`ANTHROPIC_TRANSPORT=bedrock` selects native BAML AWS Bedrock Runtime for the
Anthropic conversation tier. This setting enables **EU mode** throughout this
document. Unset or `direct` retains the direct Anthropic API.
Unknown transports and nonempty EU settings without `bedrock` refuse boot.
This changes transport, not models: Sonnet 5, Sonnet 4.6 and Haiku 4.5 keep their
existing role order, caps, retries and thinking options. No global profile or
direct API leaf is in the Bedrock fallback chains.
Implementation: [transport configuration](../../packages/harness-baml/anthropic-transport.server.ts#L24),
[role selection](../../packages/harness-baml/clients.server.ts#L746) and
[native clients](../../packages/harness-baml/baml_src/bedrock-eu.baml#L7).

The production endpoint is fixed to
`https://bedrock-runtime.eu-central-1.amazonaws.com`. Each request names one of
these EU geographic profiles:

| Model      | Profile                                       |
| ---------- | --------------------------------------------- |
| Sonnet 5   | `eu.anthropic.claude-sonnet-5`                |
| Sonnet 4.6 | `eu.anthropic.claude-sonnet-4-6`              |
| Haiku 4.5  | `eu.anthropic.claude-haiku-4-5-20251001-v1:0` |

For Frankfurt as source, AWS lists these destinations: `eu-central-1`,
`eu-north-1`, `eu-south-1`, `eu-south-2`, `eu-west-1`, `eu-west-3`. This is a
six-region EU boundary, not a single-region promise. London and Zurich must not
be substituted as source regions. Verified against the [Sonnet 5 model card](https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-anthropic-claude-sonnet-5.html),
[Sonnet 4.6 model card](https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-anthropic-claude-sonnet-4-6.html)
and [Haiku 4.5 model card](https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-anthropic-claude-haiku-4-5.html)
on 2026-12-07. Re-verify the destination rows and account terms before enabling.

The accepted trust boundary is TLS to that AWS-managed endpoint plus AWS's EU
contract and geographic-profile boundary. Native BAML does **not** enforce
HTTP redirect refusal ([upstream issue #5300](https://github.com/BoundaryML/baml/issues/5300)).
A skipped contract probe records this known limitation for a future runtime
upgrade; request-level redirect refusal is follow-up work. EU boot refuses the
native and Node switches that disable TLS certificate verification. The
separate decision transport does explicitly refuse redirects.
See [boot validation](../../packages/harness-baml/anthropic-transport.server.ts#L49)
and the [known-limitation probe](../../app/src/__tests__/lib/inference/bedrock-eu-contract.test.ts).

The owner provisions the AWS account, model access (including Anthropic's use
case form where required), and a dedicated runtime principal. Its IAM policy
must allow `bedrock:InvokeModel` and `bedrock:InvokeModelWithResponseStream` on
the three Frankfurt inference-profile ARNs and each model's foundation-model
ARN in exactly those six regions. Condition foundation-model access on the
three permitted `bedrock:InferenceProfileArn` values. No wildcard model,
global profile, Marketplace subscription or account administration permission
belongs on the runtime principal. See AWS's [cross-region inference prerequisites](https://docs.aws.amazon.com/bedrock/latest/userguide/cross-region-inference-prereq.html).

Configure the variables documented in `app/.env.example` and
`.env.production.example` in the deployment's runtime environment. Do not commit
credentials. `ANTHROPIC_BEDROCK_REGION` must be exactly `eu-central-1`.
`ANTHROPIC_BEDROCK_ACCESS_KEY_ID` and `ANTHROPIC_BEDROCK_SECRET_ACCESS_KEY` are
dedicated credentials; ambient `AWS_*` credentials and endpoints do not select
the route. Temporary access keys beginning with `ASIA` also require
`ANTHROPIC_BEDROCK_SESSION_TOKEN`. Permanent credentials may omit that token.
`ANTHROPIC_API_KEY` may be empty in Bedrock mode. EU mode disables native BAML
log output process-wide; application call records remain available with configured
credentials redacted. Restart after changing transport or credentials.

Before setting `ANTHROPIC_BEDROCK_ZDR_CONFIRMED=1`, the owner verifies applicable
account/model terms, disables model invocation logging and configures the
account's regional data-retention mode to `none` in all six destinations.
The flag records that confirmation; code cannot inspect the contract or cloud
account. See AWS's [data-retention controls](https://docs.aws.amazon.com/bedrock/latest/userguide/data-retention.html).

The systemone decision service is configured independently:

- `ANTHROPIC_EU_DECISIONS_URL`: full HTTPS URL ending exactly in `/v1/systemone`,
  without userinfo, query, fragment or a nondefault port.
- `ANTHROPIC_EU_DECISIONS_API_KEY`: its own bearer key.
- `ANTHROPIC_EU_DECISIONS_EU_CONFIRMED=1` and
  `ANTHROPIC_EU_DECISIONS_ZDR_CONFIRMED=1`: owner confirmation of EU processing,
  storage and zero retention for that service.

EU mode refuses boot until all confirmations and both routes are configured.
It never inherits `JEV_*`. Public Jev/OpenRouter hosts are refused for the EU
decision endpoint; arbitrary service geography still needs the owner's
contractual verification. Decision requests refuse redirects and never retry
on another service.
See [EU decision configuration](../../packages/harness-baml/anthropic-transport.server.ts#L104)
and the [systemone transport](../../packages/harness-baml/jev-decide.server.ts#L280).

Private-tier services keep their separate configuration. Before enabling the
regional transport, verify EU processing and storage for every configured
remote private endpoint, then record each confirmation in the runtime environment:

| Endpoint                                                                                                            | Required confirmation for remote endpoints |
| ------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| `LARGE_LLM_BASE_URL` (screen and both reasoning variants share this URL, `LARGE_LLM_API_KEY` and `LARGE_LLM_MODEL`) | `LARGE_LLM_BASE_URL_EU_CONFIRMED=1`        |
| `SMALL_LLM_BASE_URL` (summarization)                                                                                | `SMALL_LLM_BASE_URL_EU_CONFIRMED=1`        |
| `SMALL_LLM_DECISIONS_URL` (private systemone)                                                                       | `SMALL_LLM_DECISIONS_URL_EU_CONFIRMED=1`   |
| `EMBEDDINGS_LOCAL_URL` (memory and retriever)                                                                       | `EMBEDDINGS_LOCAL_URL_EU_CONFIRMED=1`      |

These are operator confirmations of the configured services' contracts and
deployment geography; the app cannot infer those facts from a URL or model name.
Literal loopback (`localhost`, `127.0.0.1`, `[::1]`) needs no separate geography
confirmation. Other HTTP(S) endpoints require confirmation, without userinfo,
query or fragment. This preserves existing private-service transport requirements,
including the Compose embedder's internal HTTP route; confirmation records its
deployment geography. Bedrock and EU systemone retain their HTTPS requirements.
Known public provider hosts and `LARGE_LLM_ROUTE=openrouter`
are incompatible with the regional transport even with confirmation flags.
Unset private endpoints remain subject to the existing private-tier availability
checks. Validation runs at boot and on every effective-tier read before routing,
budgeting or model invocation, on both tiers. Memory embedding configuration
also validates independently. Direct transport keeps its existing behavior.
See [endpoint validation](../../packages/harness-baml/anthropic-transport.server.ts)
and [effective tier](../../packages/harness-baml/tier.server.ts).

Keep `INFERENCE_TIERS=self_deployed` to continue a private-only deployment.
To offer EU Anthropic for new conversations, remove that restriction only after
the configuration and account checks above are complete. Existing rows acquire
a conservative private-history lock, including legacy rows without a tier or
with an old Anthropic selection. Their next turn and sidebar resolve to private
in Bedrock mode without rewriting historical tier values. New conversations
created explicitly on Anthropic start unlocked; selecting or running a private
turn permanently locks them for this rollout. A locked conversation cannot be
switched back to Anthropic. A failed lock read cannot resolve through a public
new-chat preference: the turn proceeds on the private tier, or is refused if that
tier is unavailable. Disabling Bedrock does not erase stored history locks; direct
mode resumes its ordinary tier resolution without enforcing those locks. Enabling
Bedrock again enforces the retained locks. There is no history-release gate in
this change.
See the [conservative schema default](../../app/src/lib/db/client.server.ts#L103),
[owner-scoped reads](../../app/src/lib/db/conversations.server.ts#L744),
[atomic writes](../../app/src/lib/db/conversations.server.ts#L786) and
[turn resolution](../../app/src/lib/inference/tier.server.ts#L114).

Graph file ingestion is disabled whenever the Bedrock transport is enabled,
including under a private-only policy. This is the explicit rollout choice until
the history-release gate exists. Egress and injection settings retain their
current defaults and switches. Prompt cache points reach the native Converse
wire. Bedrock calls render unknown cost in this change; no direct API price is
assumed. EU systemone uses reported cost when
present and otherwise remains unknown.
See [ingestion policy](../../app/src/lib/inference/tier-config.server.ts#L202),
its [executor](../../app/src/lib/app-tools/index.server.ts#L83) and
[cost accounting](../../app/src/lib/settings.ts#L493).

Deploy only after merge and independent review. The live smoke is a separate
post-merge step on dev, after the owner places credentials and confirms the
decision service, with a total USD 2 spend cap. The mocked contract tests prove
wire behavior, not cloud model access, account geography or retention terms.
