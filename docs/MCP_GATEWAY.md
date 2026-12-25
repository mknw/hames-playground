# MCP Gateway Documentation

The MCP Gateway is Docker's tool for managing and running MCP (Model Context Protocol) servers in containers. It provides a unified interface for AI clients to access multiple MCP tools through a single gateway.

## Project-Specific Setup

> **Important**: This project uses **Docker Compose** to run the MCP Gateway, NOT the `docker mcp gateway run` CLI command. This ensures a reproducible setup for VPS deployment.

### How It Works in This Project

```
┌─────────────────────────────────────────────────────────────┐
│  SolidStart UI / BAML Agent                                 │
│  (calls MCP Gateway at http://localhost:8811/mcp)           │
└─────────────────────────────────────────────────────────────┘
                              │
                              ▼
┌─────────────────────────────────────────────────────────────┐
│  MCP Gateway (docker-compose service)                       │
│  Port: 8811 | Transport: streaming                          │
│  Config: docker-compose.yaml:37-59                          │
└─────────────────────────────────────────────────────────────┘
            │                                │
            │  MCP servers (containers)      │  Backend services
            ▼                                ▼
┌────────┐┌──────┐┌───────┐┌──────┐    ┌────────┐
│neo4j-  ││fetch ││web_   ││cont- │    │ neo4j  │ :7687
│cypher  ││      ││search ││ext7  │    │        │ :7474
└────────┘└──────┘└───────┘└──────┘    └────────┘
┌───────┐┌──────┐┌──────┐              ┌────────┐
│rust-  ││mem-  ││redis │              │ redis  │ :6379
│mcp-fs ││ory   ││      │              │        │
└───────┘└──────┘└──────┘              └────────┘
```

The Neo4j box above is reached through `neo4j-relay` on ports 7474/7687.
Neo4j joins only `neo4j-internal` (`internal: true`, IPv4 gateway mode `isolated`, which needs Docker Engine >= 28: `make check-docker`); the relay is its only
peer and joins `app-network` for gateway clients. The [runtime probe](testing/neo4j-egress.md) checks forbidden connections from
Neo4j to the gateway, Redis/Postgres, public URLs and daemon-host addresses,
while rechecking inbound Bolt through the relay (#241 G13). Neo4j can reach
both internal relay listeners by design; they forward only back into Neo4j.
The recorded reachability proof is IPv4-only.

Before recreating the stack for G13, take a Neo4j dump using the currently
running image. The first `docker compose up -d` moves an older store to 5.26.32;
that store-format move cannot be undone.

No MCP server reaches the app's Postgres: agents get no database access (see
[Postgres](#postgres) below). The app reads and writes Postgres itself, through
its repositories, never through the gateway.

### Registered Servers

Exa's hosted MCP is an app-side process transport, not a Docker gateway server.
The app discovers only `web_search_exa` and `web_fetch_exa` from
`https://mcp.exa.ai/mcp?tools=…` and groups them with the existing `web` tools.
`EXA_TOOLS=both` (default), `search`, `fetch`, or `off` selects the Exa surface;
the DuckDuckGo and fetch gateway switches stay independent. `EXA_API_KEY` is
optional and read only by the app server from `app/.env` in development or the
repo-root `.env` in production. When absent, the app logs keyless mode and Exa
applies its [free rate limit](https://exa.ai/docs/get-started/exa-mcp). A failed
Exa discovery is logged and leaves existing gateway tools available. A
rate-limited (HTTP 429) or timed-out Exa call fails with its own fixed message
(never SDK detail) and is never retried. Do not
put the key in `configs/mcp-config.yaml` or the Docker catalog snapshot.

Lenny's Data (a third-party product-management newsletter and podcast archive)
is a second app-side process transport, `app/src/lib/app-tools/lennys-data.server.ts`,
reaching `https://mcp.lennysdata.com/mcp` over streamable HTTP. It is **off**
unless `LENNYS_DATA_MCP=on`. Nothing is discovered at boot, because no user is
in scope there: the tools are listed when a listed user's conversation builds
its tool set, in that user's scope. `LENNYS_DATA_MCP_TOOLS` pins each tool
with its arguments and enum values, `name(arg,arg=v1|v2)`, and only those tools
are offered, each with a `lennys_` prefix in the `lennys` namespace. So a remote
name such as `search` can never take over a gateway tool, and the server cannot
add, rename or re-argue one. The model sees a fixed description and a schema
built from the pin, with only argument types taken from the server; a call sends
only pinned arguments, and a value outside a pinned enum is refused. If the
server's live schema drifts from a tool's pin (a pinned argument gone, a
required one unpinned, a pinned enum value no longer offered), that tool is
withheld, its calls get a fixed refusal naming it, and the drift is logged once;
re-pin with the sign-in script. Auth is OAuth 2.1 with a public client and an emailed sign-in link,
which the server cannot follow, so the operator signs in once with
`scripts/lennys-data-sign-in.ts` (from `app/`) and sets
`LENNYS_DATA_MCP_CLIENT_ID`, `LENNYS_DATA_MCP_REFRESH_TOKEN` and
`LENNYS_DATA_MCP_TOOLS` from what it prints. The access token lives in memory;
one refresh is in flight at a time, shared by concurrent calls. The script also
reports whether a refresh rotates the refresh token. If it does, the env copy is
stale after the app's first refresh, so a restart needs a fresh sign-in; the app
logs the rotation once, without the value. What leaves the box is each call's
arguments, i.e. the model-written query text. The egress gate treats every call
as outgoing and gives it web search's default detector pair; results are fenced
and screened as external content. The provider's terms limit access to
personal, non-commercial use, so a second gate sits under the switch: only users
whose verified email (the Entra claim the sign-in allow-list checks) is on
`LENNYS_DATA_MCP_USERS` are offered the tools, matched exactly and
case-insensitively, never by display name. The check runs per request, at
discovery and at call time, and a routine is checked as its owning user. An
empty or unset list, or no pinned tool, is off for everyone.

| Server                | Title           | Tools                                                                     | Auth                 | Backend                      |
| --------------------- | --------------- | ------------------------------------------------------------------------- | -------------------- | ---------------------------- |
| `neo4j-cypher`        | Neo4j Cypher    | `get_neo4j_schema`, `read_neo4j_cypher` (writes off, see below)           | Password (hardcoded) | neo4j-relay → isolated neo4j |
| `fetch`               | Fetch           | `fetch`                                                                   | None                 | -                            |
| `web_search`          | DuckDuckGo      | `search`, `fetch_content`                                                 | None                 | -                            |
| `context7`            | Context7        | `resolve-library-id`, `get-library-docs`                                  | None                 | -                            |
| `rust-mcp-filesystem` | Rust Filesystem | `read_text_file`, `write_file`, `edit_file`, `search_files`, +10 more     | None (volume mounts) | -                            |
| `redis`               | Redis           | `get`, `set`, `delete`, `hget`, `hset`, `lpush`, `sadd`, `zadd`, +24 more | Password (hardcoded) | redis container              |

### Configuration Strategy

The gateway supports two mechanisms for providing credentials to MCP servers:

| Mechanism                           | Set via                                        | Requires                         |
| ----------------------------------- | ---------------------------------------------- | -------------------------------- |
| `env:` templates (`{{server.key}}`) | `mcp-config.yaml` or `mcp-config-set` tool     | Config values in mcp-config.yaml |
| `secrets:` entries                  | `--secrets` flag (Docker Desktop or .env file) | Secrets provider on gateway      |

**This project's approach**: hardcode credentials for infrastructure we control (neo4j, redis) in `mcp-config.yaml`, matching the container defaults. A server needing a _user-provided_ credential would use the env template hack instead, so that `mcp-config-set` can supply the value at runtime without a `--secrets` provider; the GitHub server was the only one that did, and it was removed in #226 E3 (no agent used it, and the `gh` CLI covers this repo's own GitHub work).

| Server       | Credential | Strategy                                                                                                                |
| ------------ | ---------- | ----------------------------------------------------------------------------------------------------------------------- |
| neo4j-cypher | `password` | `${NEO4J_PASSWORD}` placeholder in mcp-config.yaml, filled from the repo-root `.env` by the `mcp-config` render service |
| redis        | `password` | Hardcoded in mcp-config.yaml (empty, alpine default)                                                                    |

### Configuration Files (Source of Truth)

| File                        | Purpose                                   | Verify                   |
| --------------------------- | ----------------------------------------- | ------------------------ |
| `docker-compose.yaml:37-56` | Gateway service definition                | Port 8811, servers list  |
| `custom-catalog.yaml`       | MCP server definitions with env mappings  | All 8 servers            |
| `mcp-config.yaml`           | Server connection parameters and defaults | Neo4j, Redis credentials |

### Current Docker Compose Configuration

From `docker-compose.yaml`:

```yaml
mcp-gateway:
  image: docker/mcp-gateway@sha256:… # pinned by digest (#417); see the comment in docker-compose.yaml
  restart: unless-stopped
  command:
    - --enable-all-servers
    - --config=/mcp/rendered/config.yaml # written by the `mcp-config` service
    - --catalog=/mcp/custom-catalog.yaml
    - --transport=streaming
    - --port=8811
    - --verbose
  volumes:
    - /var/run/docker.sock:/var/run/docker.sock
    - mcp_config:/mcp/rendered:ro
    - ./configs/custom-catalog.yaml:/mcp/custom-catalog.yaml:ro
    - ./configs/catalog.yaml:/mcp/catalog.yaml:ro
    - ./docker-config.json:/root/.docker/config.json:ro
  ports:
    - "8811:8811"
  networks:
    - app-network
  depends_on:
    neo4j:
      condition: service_healthy
```

### Starting the Gateway

```bash
# Build the gateway's fetch and web_search servers, which no registry has (#754)
make mcp-images

# Start all services (including gateway)
docker compose up -d

# View gateway logs
docker compose logs -f mcp-gateway

# Apply a changed configs/mcp-config.yaml or catalog: render it again, then
# recreate the gateway. A plain restart re-reads the OLD render (see "Neo4j
# writes" below).
docker compose run --rm mcp-config
docker compose up -d --no-deps --force-recreate mcp-gateway
```

### Redirects from `fetch` and `fetch_content` (#754)

The egress gate judges the address a fetch tool is given. A server
that follows a redirect would then contact an address nothing judged, so the two
servers that take an address run from images built here (`make mcp-images`,
sources in `docker/fetch-guard/`): the pinned upstream image plus a rule on the
HTTP client's redirect step.

- A redirect is followed when it keeps the host, or only adds or removes a
  leading `www.`. The scheme and the port may change, `https` to `http` included.
- Any other host is refused at every hop. The tool returns an error that says so
  without naming the target.
- `fetch` reads `robots.txt` first, so a site whose `robots.txt` redirects to
  another host is refused too.
- The setting is per server, `fetch.redirects` and `web_search.redirects` in
  `configs/mcp-config.yaml`. Unset keeps the rule; `any` follows every redirect.
- The hosted Exa tools fetch on Exa's side and are not covered.

A missing image leaves that server with no tools. A gateway that was already
running keeps its old images until it is recreated
(`docker compose up -d --no-deps --force-recreate mcp-gateway`).
`scripts/check-fetch-redirects.sh --mutations` runs the rule inside both images.

### When the gateway is not there (#276)

Every gateway read in the app degrades rather than throwing, which is right on
its own and used to add up to something wrong: with the gateway refusing
connections, `listTools()` returned only the app-side tools, so each agent's
`tools.<namespace> ?? []` handed its loop an empty allowlist, the loop called
nothing, and the synthesizer answered the question anyway. A `done` row and a
confident answer no tool contributed to.

What happens now, items 1–3 in `packages/harness-patterns/` and item 4 in `packages/harness-baml/baml-adapters.server.ts`:

1. **`mcp-client.server.ts` recovers what it owns.** A failed `listTools` is
   retried once per lease (`withReconnect`), and if that fails the WHOLE
   connection pool is rebuilt and the call is tried once more — a gateway
   restart drops all four pooled keep-alives at once, and the per-lease
   reconnect only heals the one it was holding.
2. **`gateway-health.server.ts` records the outcome.** Only `listTools` writes
   it: a failing tool CALL is ordinary (the controller sees the error and
   decides), while a catalog that cannot be fetched means no tool can be chosen
   at all. One successful read clears it.
3. **The loops refuse instead of guessing.** `simpleLoop` / `actorCritic` that
   lost the gateway's tools _while the gateway is known unreachable_ record an
   `irrecoverable` error naming the outage, which stops the chain
   (`errorSeverity`, see the harness SPEC) so the synthesizer never answers
   around the hole. An empty list with a healthy gateway is left alone — the
   sandbox agents pass one deliberately, since their tools arrive over
   `docker exec`.

   **"Lost the gateway's tools" is not the same as "has no tools", and reading
   it as the latter left the default agent uncovered** (#278 F1). `listTools`
   degrades to the app-side tools, so a pattern handed `tools.all` gets the nine
   `graph_*` tools rather than `[]`: the removed `general` agent's surface was amputated, not
   empty, and a length check let it answer a dead gateway with a confident
   `done`. It cannot be settled by inspecting the NAMES either — every app-side
   tool is in the `graph` namespace, so a robbed agent of that kind held exactly the list
   `microsoft-365` composes on purpose from `tools.graph`, and that agent needs
   no gateway at all. The distinction is provenance: `tools.server.ts` marks the
   `all` array when the catalog read behind it did not reach the gateway, and
   the guard fires on an empty list OR a marked one. Per-namespace lists are
   deliberately unmarked — a gateway namespace has no key at all under an
   outage, so it already arrives as `[]`.

4. **A degraded catalog is not cached.** The adapters' tool-description cache is
   module-level with no expiry and no invalidation on recovery, so one read
   taken during an outage used to make the controller's AVAILABLE TOOLS block
   empty for the rest of the PROCESS — long after the gateway came back. The
   loop still held its allowlist, so nothing refused: the model was shown no
   tools, picked one it had never been offered, and was rejected. It now returns
   the degraded list without storing it.

**The app does not restart the gateway container, deliberately.** It could — the
docker socket is reachable in both shapes the app runs in — and it should not:
the gateway is shared by every user, so one degraded conversation would tear
down everyone else's in-flight tool calls; the socket is root-equivalent and is
mounted for the sandbox alone; the service is already `restart: unless-stopped`,
so Docker restarts a gateway that exits; and `MCP_GATEWAY_URL` may name a
gateway that is not this deployment's container at all. The case a hook would
add is a gateway that is up and wedged, which is an owner decision. Until then,
the command above is the operator's, and the app's job is to say the tools are
unavailable rather than to pretend otherwise.

---

## General MCP Gateway Reference

The sections below are general reference documentation for the Docker MCP Gateway. For local development with Claude Desktop or other CLI usage, you can use the `docker mcp` CLI plugin.

### CLI Plugin Installation (Optional)

```bash
git clone https://github.com/docker/mcp-gateway.git
cd mcp-gateway
mkdir -p "$HOME/.docker/cli-plugins/"
make docker-mcp
```

After installation:

```bash
docker mcp --help
```

### CLI Usage (Not Used in This Project)

These commands are for reference only. This project uses Docker Compose instead.

```bash
# Run with stdio transport (for single client like Claude Desktop)
docker mcp gateway run

# Run with HTTP streaming
docker mcp gateway run --port 8811 --transport streaming

# Run specific servers only
docker mcp gateway run --servers neo4j-cypher,fetch

# Enable ALL servers from catalogs
docker mcp gateway run --enable-all-servers

# Run with verbose logging
docker mcp gateway run --verbose --log-calls

# Dry run (test configuration without starting)
docker mcp gateway run --verbose --dry-run
```

## Command Line Flags

### Server Selection

| Flag                   | Description                                                 |
| ---------------------- | ----------------------------------------------------------- |
| `--servers`            | Comma-separated list of server names to enable              |
| `--enable-all-servers` | Enable all servers from loaded catalogs                     |
| `--working-set`        | Use a named working set (requires feature flag)             |
| `--tools`              | Filter specific tools (format: `server:tool` or `server:*`) |

### Configuration

| Flag         | Description                                            |
| ------------ | ------------------------------------------------------ |
| `--catalog`  | Path to catalog file(s)                                |
| `--config`   | Path to config file(s)                                 |
| `--registry` | Path to registry file(s)                               |
| `--secrets`  | Secret provider path(s), e.g., `docker-desktop:./.env` |

### Transport

| Flag          | Description                                     |
| ------------- | ----------------------------------------------- |
| `--transport` | `stdio`, `sse`, or `streaming` (default: stdio) |
| `--port`      | TCP port for sse/streaming transport            |

### Resources

| Flag       | Description                          |
| ---------- | ------------------------------------ |
| `--cpus`   | CPUs per MCP server (default: 1)     |
| `--memory` | Memory per MCP server (default: 2Gb) |

### Debugging

| Flag          | Description                                   |
| ------------- | --------------------------------------------- |
| `--verbose`   | Enable verbose output                         |
| `--log-calls` | Log tool calls (default: true)                |
| `--dry-run`   | Test configuration without listening          |
| `--watch`     | Auto-reload on config changes (default: true) |

### Security

| Flag                  | Description                                          |
| --------------------- | ---------------------------------------------------- |
| `--block-secrets`     | Block secrets in tool communications (default: true) |
| `--block-network`     | Block forbidden network resources                    |
| `--verify-signatures` | Verify server image signatures                       |

## Auto-Discovery and Dynamic Tools

### Enable All Servers

Use `--enable-all-servers` to enable every server in your loaded catalogs:

```bash
docker mcp gateway run --enable-all-servers --transport streaming --port 3000
```

### Dynamic Tools Feature

The `dynamic-tools` feature (enabled by default upstream) adds the gateway's own management tools to the tool list it serves: `mcp-find`, `mcp-add`, `mcp-remove`, `mcp-exec`, `mcp-config-set` and `code-mode` (plus `mcp-create-profile` / `mcp-activate-profile` with profiles, `find-tools` with an embeddings client, and a `code-mode-<name>` tool per script `code-mode` builds).

**This repo turns it off, in two places** (#412, #420). Agents read `mcp-exec` as a hidden shell and `mcp-add`'s "Successfully added 0 tools" as a success, and none of them needs to reconfigure the gateway.

- **At the gateway:** `docker-config.json` sets `"dynamic-tools": "disabled"`. Keep the key: a missing file or key means enabled.
- **In the app:** `listTools()` in `packages/harness-patterns/mcp-client.server.ts` drops those names from the catalog, and logs once if the gateway lists them anyway.

**Note**: The gateway also disables dynamic tools by itself when `--servers` is given without `--enable-all-servers`, which is how the production overlay starts it.

### Neo4j writes

Agents are read-only against Neo4j (#403), and the same two-place shape holds it:

- **At the server:** `configs/mcp-config.yaml` sets `read_only: true` for `neo4j-cypher`. The catalog passes it to the pinned `mcp-neo4j-cypher` 0.5.0 as `NEO4J_READ_ONLY`, which then does not offer `write_neo4j_cypher`.
- **In the app:** `listTools()` leaves `write_neo4j_cypher` out of the catalog every agent's tool list is built from, and logs once if the gateway lists it. Every loop's allowlist check refuses it too, so an allowlist written by hand cannot hand it back.

A changed config reaches a running gateway only when it is rendered again and the gateway is recreated: `docker compose run --rm mcp-config && docker compose up -d --no-deps --force-recreate mcp-gateway`. The gateway reads the copy the one-shot `mcp-config` service renders into a volume, so three near-misses leave it on the old config: `docker compose restart mcp-gateway` and a plain `up -d` both keep the config it read at start, and `--no-deps --force-recreate mcp-gateway` on its own recreates it without re-rendering. `docker compose up -d --force-recreate mcp-gateway` without `--no-deps` also works, because the renderer re-runs as the gateway's dependency, but it recreates any dependency whose definition has drifted, `neo4j` included; the two-step form cannot touch `neo4j`.

### Postgres

No agent reaches Postgres (#412). Running agents were never meant to query the app's own database, and the `general` agent, since removed, handed every tool the gateway lists to its loop, so the two-place shape was built to hold it and still holds it here:

- **At the gateway:** the `database-server` MCP server is gone from `configs/custom-catalog.yaml` and from the gateway config, and the `mcp-config` render service is no longer given `POSTGRES_PASSWORD`. A host config that still carries the `${POSTGRES_PASSWORD}` placeholder is refused at render, by name, rather than filled into a database URL; delete its `database-server` block.
- **In the app:** `listTools()` leaves the server's tools (`query_database`, `execute_sql`, `list_tables`, `describe_table`, `connect_to_database`, `get_connection_examples`, `get_current_database_info`) out of the catalog every agent's tool list is built from, through the same list as `write_neo4j_cypher`, and logs once if the gateway lists them. Every loop's allowlist check refuses them too.

To drop the server from a running gateway, render and recreate it the way the section above says: `docker compose run --rm mcp-config && docker compose up -d --no-deps --force-recreate mcp-gateway`. Recreating is what picks up the changed catalog too. Then `docker compose logs mcp-gateway | grep -E 'Those servers are enabled|tools listed'` should name no `database-server`.

### Self-Describing Images

Docker images can include their own catalog metadata via labels:

```bash
docker mcp gateway run --server docker://namespace/image:latest
```

The image must have:

```dockerfile
LABEL io.docker.server.metadata="{... server metadata JSON ...}"
```

## Catalog Management

### Default Catalog

The gateway uses Docker's online catalog by default:

- v2: `http://desktop.docker.com/mcp/catalog/v2/catalog.yaml`
- v3: `http://desktop.docker.com/mcp/catalog/v3/catalog.yaml` (with OAuth DCR)

### Custom Catalogs

#### Create a Catalog

```bash
docker mcp catalog create my-catalog
```

#### Bootstrap from Docker's Catalog

```bash
docker mcp catalog bootstrap ./starter-catalog.yaml
```

#### Add Servers to Catalog

```bash
docker mcp catalog add my-catalog server-name ./source.yaml
```

#### Import from MCP Registry

```bash
docker mcp catalog import my-catalog \
  --mcp-registry https://registry.modelcontextprotocol.io/v0/servers/{id}
```

### Catalog YAML Format

```yaml
name: my-catalog
displayName: My Custom Catalog
registry:
  server-name:
    description: Server description
    title: Display Name
    type: server
    image: mcp/server@sha256:...
    tools:
      - name: tool_name
    env:
      - name: ENV_VAR
        value: "{{server-name.config_key}}"
    secrets:
      - name: server-name.secret
        env: SECRET_ENV
    config:
      - name: server-name
        type: object
        properties:
          config_key:
            type: string
```

**Important**: Always use SHA256 digests (`@sha256:...`) not tags (`:latest`) for image references.

## Configuration Files

### mcp-config.yaml

Server-specific configuration:

```yaml
server-name:
  config_key: value
  another_key: another_value
```

### registry.yaml

List of enabled servers:

```yaml
servers:
  - neo4j-cypher
  - fetch
```

### tools.yaml

Tool filtering per server:

```yaml
neo4j-cypher:
  - read_neo4j_cypher
  - get_neo4j_schema
```

## Feature Flags

Manage experimental features:

```bash
# List features
docker mcp feature ls

# Enable a feature
docker mcp feature enable <feature-name>

# Disable a feature
docker mcp feature disable <feature-name>
```

### Available Features

| Feature             | Default  | Description                                        |
| ------------------- | -------- | -------------------------------------------------- |
| `dynamic-tools`     | enabled  | Internal MCP tools (mcp-find, mcp-add, mcp-remove) |
| `mcp-oauth-dcr`     | enabled  | Dynamic Client Registration for OAuth              |
| `oauth-interceptor` | disabled | GitHub OAuth flow interception                     |
| `working-sets`      | disabled | Working set management                             |
| `tool-name-prefix`  | disabled | Prefix tool names with server name                 |

## Working Sets

Working sets organize collections of MCP servers for different contexts.

### Enable Feature

```bash
docker mcp feature enable working-sets
```

### Create Working Set

```bash
docker mcp workingset create --name dev-tools \
  --server docker://mcp/filesystem:latest
```

### Use Working Set

```bash
docker mcp gateway run --working-set dev-tools
```

### Share via OCI Registry

```bash
# Push
docker mcp workingset push my-set docker.io/org/my-set:v1.0

# Pull
docker mcp workingset pull docker.io/org/my-set:v1.0
```

## Connecting Clients

### Claude Desktop

```json
{
  "mcpServers": {
    "MCP_DOCKER": {
      "command": "docker",
      "args": ["mcp", "gateway", "run"]
    }
  }
}
```

### Python Client

```python
# Use streaming transport
endpoint = "http://localhost:8811/mcp"
```

## Troubleshooting

### Debug Startup

```bash
docker mcp gateway run --verbose --dry-run
```

### Check Specific Server

```bash
docker mcp gateway run --verbose --dry-run --servers=server-name
```

### List Available Tools

```bash
docker mcp tools ls
docker mcp tools ls --verbose
```

### Call a Tool Directly

```bash
docker mcp tools call tool-name param=value
```

### View Gateway Logs (Docker Compose)

```bash
docker logs <gateway-container-name>
```

### Common Issues

#### Server Not Found

- Check server name spelling
- Verify catalog contains the server
- Use `docker mcp catalog show` to list available servers

#### Image Pull Errors

- Use SHA256 digests, not `:latest` tags in custom catalogs
- Verify image exists: `docker pull mcp/server-name`

#### Network Issues

- Ensure Docker socket is mounted: `/var/run/docker.sock:/var/run/docker.sock`
- Use Docker service names for inter-container communication

#### Environment Variable Mapping

- Check catalog `env` section maps correctly to server expectations
- Some servers expect different env var names than the catalog default

## Server Management Commands

```bash
# List enabled servers
docker mcp server ls

# Enable servers
docker mcp server enable server1 server2

# Disable servers
docker mcp server disable server-name

# Inspect server details
docker mcp server inspect server-name

# Reset (disable all)
docker mcp server reset
```

## Configuration Management

```bash
# Read current config
docker mcp config read

# Write config
docker mcp config write '<yaml>'

# Reset config
docker mcp config reset
```

## Security

### Secrets Management

- Use Docker Desktop's secrets API (default)
- Or provide `.env` file: `--secrets=docker-desktop:./.env`

### OAuth

```bash
docker mcp oauth --help
docker mcp oauth ls
docker mcp oauth revoke <server>
```

### Policies

```bash
docker mcp policy --help
```

## Resources

- [MCP Specification](https://spec.modelcontextprotocol.io/)
- [Docker MCP Catalog](https://hub.docker.com/mcp)
- [MCP Gateway GitHub](https://github.com/docker/mcp-gateway)
- [Docker Desktop Documentation](https://docs.docker.com/desktop/)
