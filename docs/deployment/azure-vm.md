# Deploying to a single Azure VM (or any VPS)

> **⚠️ PRELIMINARY PLAN — not a validated runbook.** Treat every step here as a
> proposal to be checked against the box you are actually building, not as a
> procedure that has been executed end to end. It has not been rehearsed on a
> clean VM.
>
> **Secrets will be pushed to Azure later**, so keep that destination in mind
> while reading: the `app/.env` + `configs/mcp-config.yaml` files below are the
> interim shape, and the intended end state is Key Vault → an `EnvironmentFile`
> materialized at boot via the VM's managed identity (§11, §12). Do not design
> anything around the plaintext-file layout surviving.

> **For the colleague preview, start at [`../PREVIEW.md`](../PREVIEW.md)
> instead.** It is the container run shape of this same box, wired end to end
> and reduced to an executable sequence: `docker-compose.prod.yaml`,
> `.env.production.example`, a Caddy service, `scripts/backup-preview.sh`, a
> smoke checklist and a rollback. This document stays the reference for the
> architecture and for the systemd run shape; where the two disagree about the
> container path, PREVIEW.md is the newer one.

Lift-and-shift runbook for the current architecture. It maps 1:1 to what the
app needs at runtime, so it works on a plain VPS or an Azure VM identically —
"push to Azure" here just means "an Azure Linux VM running this stack."

> Not yet suitable for multi-replica / autoscale. The app keeps per-session run
> state, the sandbox `AttachmentTable`, and background jobs **in process memory**,
> so it runs as a **single long-lived instance**. Scaling out first needs the
> state externalized (#105) and the sandbox made remote (#78).

---

## Topology (one VM)

```
                         Internet
                            │  443 / 80
                    ┌───────▼────────┐
                    │     Caddy      │  TLS termination (auto Let's Encrypt)
                    └───────┬────────┘
                            │  127.0.0.1:3444
        ┌───────────────────▼───────────────────┐
        │  UI (SolidStart)  — systemd, on host   │  `pnpm start` (vinxi start)
        │  • shells `docker run` for sandboxes    │  needs docker CLI + node-pty
        │  • node-pty for the Shell terminal      │  cwd = app/  (resolves ../configs)
        └───┬───────────┬──────────┬─────────┬────┘
   localhost│           │          │         │ /var/run/docker.sock
      5432  │      7687 │     8811 │    8090 │ (sandbox + gateway spawn containers)
   ┌────────▼──┐ ┌──────▼───┐ ┌────▼─────┐ ┌─▼──────────┐
   │ postgres  │ │  neo4j   │ │ mcp-     │ │ embeddings │   ← `docker compose`,
   │  :5432    │ │  :7687   │ │ gateway  │ │ (optional) │     ports bound to
   │ (convos)  │ │(apoc+n10s)│ │ :8811    │ │  :8090     │     127.0.0.1 only
   └───────────┘ └──────────┘ └────┬─────┘ └────────────┘
   redis-stack :6379 (DataStash)   │ mounts docker.sock, spawns 1 container/MCP-server
```

The Neo4j ports in the diagram belong to `neo4j-relay`, which forwards into
Neo4j's isolated internal network (#241 G13); Neo4j itself publishes no ports.

**Why this guide runs the UI on the host:** it shells out to `docker run -d --rm …`
for compute sandboxes (`docker-backend.server.ts:291`) and uses `node-pty` for the
Shell terminal, and a host `systemd` service gives it a native `docker` CLI and a
native `node-pty` with the least friction. That is still the deployment shape
described below.

The container route now exists as an alternative (#197): `app/Dockerfile` plus the
`app` compose service, which covers exactly those two needs — the image carries a
`docker` CLI and mounts `/var/run/docker.sock` (sandbox containers become siblings
on the host), and `node-pty` is compiled inside the image for the image's own
platform. Everything else in this guide (§4 `.env`, §6 secrets, §8 Caddy) applies
either way; the difference is that steps 6–7's `pnpm build` + `systemd` unit become
`docker compose build app && docker compose up -d app`, with Caddy proxying to the
same `127.0.0.1:3444`. See [`docs/DOCKER_COMPOSE.md`](../DOCKER_COMPOSE.md#app-the-solidstart-app-197).
The compose `app` service publishes `127.0.0.1:3444:3444` in the base file and
again (via `!override`) in `docker-compose.prod.yaml`. That binding is the point:
a bare `3444:3444` would be bound to `0.0.0.0` and — because Docker writes its
own iptables rules — reach the host regardless of `ufw`, unlike every other port
pinned to `127.0.0.1` in the diagram above.

---

## 1. Provision the VM

- **Architecture: x86 / amd64.** This sidesteps the redis-stack arm64 SIGILL bug
  (see `docker-compose.override.yml`); on x86 the native image just works, delete
  that override.
- **Size:** start around **4 vCPU / 16 GB** (e.g. Azure `Standard_D4s_v5`). Neo4j
  (+apoc+n10s), redis-stack, Postgres, the Node server, _and_ N concurrent sandbox
  containers all share this box. Bump RAM if you raise the sandbox cap.
- **OS:** Ubuntu 22.04 / 24.04 LTS.
- **Disk:** Premium SSD, 64 GB+ (Docker images + the three data volumes).
- **Network security group — open only:**
  - `22` (SSH) — ideally restricted to your IP.
  - `80` + `443` (Caddy).
  - **Nothing else.** Postgres/Redis/Neo4j/gateway stay on `127.0.0.1` (step 4).

## 2. Install prerequisites

```bash
# Docker Engine + compose plugin
curl -fsSL https://get.docker.com | sh
sudo usermod -aG docker "$USER"   # log out/in so the UI service user can use docker

# Node 22 + pnpm (via corepack)
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt-get install -y nodejs
sudo corepack enable && corepack prepare pnpm@latest --activate

# Caddy (reverse proxy + auto-TLS)
sudo apt-get install -y debian-keyring debian-archive-keyring apt-transport-https
# ...add Caddy's apt repo, then:
sudo apt-get install -y caddy
```

## 3. Code + configs

```bash
test "$(id -u)" -ne 0 || exit 1
sudo install -d -o "$(id -un)" -g "$(id -gn)" -m 0755 /opt/hames
( umask 022; git clone <repo> /opt/hames ) && cd /opt/hames
```

Keep the repo layout intact — **`app/` and `configs/` must stay siblings**: the
server resolves the MCP catalog via `path.resolve(process.cwd(), '..', 'configs', …)`
with cwd = `app/` (`server-catalog.server.ts:42`).

Create the config files with **real** values (`app/.env` is git-ignored;
**`configs/mcp-config.yaml` and `docker-config.json` are tracked**):

- **`configs/mcp-config.yaml`** — the enabled-servers list + secrets (neo4j
  password, …). The tracked copy ships the compose file's laptop-only
  placeholder credentials; on the VM, overwrite it with the real values, then
  keep Git from committing or overwriting your edit:

  ```bash
  ( umask 022; git update-index --skip-worktree configs/mcp-config.yaml )
  # before pulling config updates: --no-skip-worktree, move your values aside,
  # pull, re-apply them, re-run the command above
  ```

  `skip-worktree` is load-bearing here: a gitignore rule cannot protect a
  tracked file, so it is the only thing standing between `git add -A` and
  publishing a real password to a public repo. Pre-provision statically;
  there is no runtime secret-setting on a Linux host.

- **`docker-config.json`** — mounted read-only into the gateway. The tracked
  copy sets the gateway's `dynamic-tools` feature to `"disabled"`, which keeps
  the gateway's own management tools (`mcp-find`, `mcp-add`, `mcp-exec`, …)
  off every agent's tool list (#412, #420). Keep the `features` block: without
  it the gateway turns them back on. **Never put registry credentials in this
  file.** It is tracked in a public repo, and Docker `auths` entries are
  `user:password` in base64. The pinned gateway does not read them for its
  pulls anyway: it authenticates only through Docker Desktop's backend
  (upstream `pkg/docker/token.go`). If a server image is private, run
  `docker login` and `docker pull <image>` on the host as the deploying user.
  The credentials then live in that user's `~/.docker/config.json`, outside the
  repo. The gateway runs catalog servers with `--pull never`, so it uses the
  image the daemon already has.
- **`app/.env`** — see the env table in step 9.

## 4. Harden the compose stack for a public host ⚠️

The committed `docker-compose.yaml` now binds every published port to
`127.0.0.1` and reads both database passwords from the root `.env`, but it is
still the laptop file: **a hand-edited or older copy that publishes on `0.0.0.0`
is, on a public VM, an internet-exposed database.** The overlay below closes
that on its own rather than relying on the base staying hardened.

> The tracked `docker-compose.prod.yaml` now does this, and does it better than
> the git-ignored override below: an untracked file on the server cannot be
> reviewed, and the passwords in it are literals rather than `${VAR:?}`
> substitutions that fail the bring-up when unset. Prefer it — see
> [`../PREVIEW.md` §3](../PREVIEW.md). What follows is the older hand-rolled
> equivalent, kept for the systemd shape.

Add a server-side `docker-compose.override.yml` (git-ignored) binding every
published port to loopback, and change the default passwords:

```yaml
# /opt/hames/docker-compose.override.yml  (production)
services:
  postgres:
    ports: ["127.0.0.1:5432:5432"]
    environment: ["POSTGRES_PASSWORD=<STRONG_PW>"]
  neo4j:
    environment: ["NEO4J_AUTH=neo4j/<STRONG_PW>"]
  neo4j-relay:
    ports: ["127.0.0.1:7474:7474", "127.0.0.1:7687:7687"]
  redis:
    ports: ["127.0.0.1:6379:6379"]
  mcp-gateway:
    ports: ["127.0.0.1:8811:8811"]
  # (drop the arm64 `platform: linux/amd64` override — you're on x86 now)
```

The UI reaches all of these over `localhost`, so loopback binding is transparent
to the app and closes the exposure.

Neo4j itself has no published ports and sits only on `neo4j-internal`
(`internal: true`, IPv4 gateway mode `isolated`), with `neo4j-relay` as its only peer (#241 G13). The relay
publishes HTTP/Bolt on loopback for the host app and SSH tunnels; container
consumers use `neo4j-relay`. APOC and n10s are installed during image build,
so startup needs no egress. CSV file URLs and APOC file imports are disabled.
Before recreating the stack, take a Neo4j dump using the currently running
image. The first `docker compose up -d` after adopting G13 moves an older store
to 5.26.32; that store-format move cannot be undone. Docker Engine >= 28 is
required for the isolated bridge (see [Docker Compose](../DOCKER_COMPOSE.md)).
After adopting G13, the owner must recreate their own stack once with
`docker compose up -d`. The opt-in isolation check and red mutation are in
[Neo4j egress check](../testing/neo4j-egress.md).

## 5. Bring up the backing tier

```bash
cd /opt/hames
# The gateway's fetch and web_search servers are built here, not pulled (#754).
docker build -t hames-mcp-fetch:local -f docker/fetch-guard/Dockerfile.fetch docker/fetch-guard
docker build -t hames-mcp-web-search:local -f docker/fetch-guard/Dockerfile.web-search docker/fetch-guard
docker compose up -d                 # (Engine >= 28 is gated by bootstrap-vps.sh) neo4j, postgres, redis-stack, mcp-gateway, doc-convert
docker compose ps                    # all healthy?

# Build the sandbox base image — the compute sandbox needs it or every run fails
docker build -t kg-sandbox:base rootfs/     # matches SANDBOX_IMAGE default
```

## 6. Build + run the UI (systemd)

```bash
cd /opt/hames/app
pnpm install --frozen-lockfile      # builds node-pty natively for node 22
pnpm build                          # vinxi build → .output/
```

`/etc/systemd/system/hames-app.service`:

```ini
[Unit]
Description=hames-app UI (SolidStart)
After=network-online.target docker.service
Requires=docker.service

[Service]
Type=simple
User=hames                          # a user in the `docker` group
WorkingDirectory=/opt/hames/app     # cwd must be app/ so ../configs resolves
EnvironmentFile=/opt/hames/app/.env
Environment=PORT=3444
Environment=HOST=127.0.0.1
Environment=NODE_ENV=production     # `vinxi start` does NOT set it — see below
ExecStart=/usr/bin/pnpm start       # vinxi start — serves .output/
Restart=on-failure
RestartSec=3

[Install]
WantedBy=multi-user.target
```

**`NODE_ENV` is on the unit because nothing else sets it.** `vinxi start` sets
`PORT`, `HOST` and `SERVER_PRESET` and stops there — only `vinxi build` sets
`NODE_ENV` — so this unit ran the server with it unset. Nothing about the app
should key security behaviour off it for that reason (the session cookie's
`Secure` flag used to, and now keys off `import.meta.env.DEV`, which the bundler
fixes at build time), but any dependency that reads it still sees "not
production", so set it here. The `app` compose service gets it from the image
(`app/Dockerfile`) and needs nothing.

```bash
sudo systemctl daemon-reload && sudo systemctl enable --now hames-app
journalctl -u hames-app -f
```

## 7. Embeddings backend (only if you use DataStash / retriever search)

The Data Stash pipeline needs an embedder. Two options:

- **Self-host** a `llama-server --embedding` on `:8090` (needs the GGUF model on
  disk) as its own systemd unit, and set `EMBEDDINGS_PROVIDER=local` +
  `EMBEDDINGS_LOCAL_URL=http://127.0.0.1:8090/v1`. **The `/v1` suffix is
  required** — the value is used as `` `${baseUrl}/embeddings` ``
  (`embeddings.server.ts`), and both the code default and the compose service
  include it.
- **The container run shape** ([`PREVIEW.md`](../PREVIEW.md)) needs none of
  the above: the compose `embedder` service (profile `app`, mounts `./models`
  read-only) is reached by the app as `http://embedder:8090/v1` over the compose
  network and **publishes no port at all** — not even on loopback, in the base
  file or the production overlay. Memory text is embedded there (#419), so
  keep it unreachable from outside; if a host-run process truly needs it, add a
  git-ignored override binding `127.0.0.1` and nothing wider.
- **Hosted provider** — not selectable by env alone: the app boots only with
  `local` or a provider declared trusted in code (`TRUSTED_EMBEDDING_PROVIDERS`),
  because the retriever's query reaches the embedder without the egress gate.
  `openrouter` is not declared trusted, so boot refuses it. (`local` names the
  wire format: point `EMBEDDINGS_LOCAL_URL` only at a box the deployment runs.)

If you don't use DataStash search, you can skip this.

## 8. Reverse proxy + TLS

`/etc/caddy/Caddyfile`:

```
your.domain.com {
    reverse_proxy 127.0.0.1:3444
}
```

```bash
sudo systemctl reload caddy    # auto-provisions a Let's Encrypt cert
```

## 9. Environment reference (`app/.env`)

Every var the server reads (`grep process.env src/`), with its localhost default:

| Var                                                                       | Purpose                                                                | Default / note                                                                                                                          |
| ------------------------------------------------------------------------- | ---------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `ANTHROPIC_API_KEY`                                                       | **Required** — every BAML chain, and the only LLM key                  | —                                                                                                                                       |
| `OPENROUTER_API_KEY`                                                      | the `openrouter` embedding provider only                               | unused: boot refuses `EMBEDDINGS_PROVIDER=openrouter`                                                                                   |
| `DATABASE_URL`                                                            | Postgres (conversations)                                               | `postgresql://postgres:password@localhost:5432/hames` — **override the password**                                                       |
| `MCP_GATEWAY_URL`                                                         | MCP gateway endpoint                                                   | `http://localhost:8811/mcp`                                                                                                             |
| `MCP_GATEWAY_POOL_SIZE`                                                   | warm gateway connections kept in the client pool (#120)                | `4` — leases isolate reconnects; extra concurrent calls open a short-lived overflow connection rather than queueing                     |
| `NEO4J_USER` / `NEO4J_PASSWORD`                                           | direct Neo4j driver                                                    | resolves to `bolt://localhost:7687` on host (`config/endpoints.ts:37`)                                                                  |
| `COMPUTE_BACKEND`                                                         | sandbox backend                                                        | `docker` (firecracker `#78` not implemented)                                                                                            |
| `SANDBOX_IMAGE`                                                           | sandbox container image                                                | `kg-sandbox:base` (built in step 5)                                                                                                     |
| `DOCKER_BIN`                                                              | docker CLI path                                                        | `docker`                                                                                                                                |
| `EMBEDDINGS_PROVIDER` / `EMBEDDINGS_LOCAL_URL` / `EMBEDDINGS_LOCAL_MODEL` | DataStash embedder                                                     | see step 7                                                                                                                              |
| `AZURE_TENANT_ID` / `AZURE_CLIENT_ID` / `AZURE_CLIENT_SECRET`             | **Required** — Microsoft Entra sign-in (#119)                          | from the app registration; see [`entra-setup.md`](entra-setup.md)                                                                       |
| `AUTH_SESSION_SECRET`                                                     | **Required** — HMAC key signing the auth cookies                       | `openssl rand -base64 32`                                                                                                               |
| `TOKEN_ENCRYPTION_KEY`                                                    | encrypts the per-user MSAL token cache at rest (#110)                  | HKDF-derived from `AUTH_SESSION_SECRET` when unset; **set it explicitly in prod** so the two can rotate independently                   |
| `DATA_ENCRYPTION_KEY`                                                     | **Required** — encrypts stored conversations and personal data at rest | `openssl rand -base64 32`. No fallback, by design. See the escrow warning below                                                         |
| `AUTH_REDIRECT_URI` / `AUTH_POST_LOGOUT_REDIRECT_URI`                     | OIDC redirect / post-logout URIs                                       | default to port **3444**; the redirect MUST match one registered on the app. Its origin gates every write (#455): **required in prod**  |
| `AZURE_GRAPH_SCOPES`                                                      | override the delegated Graph scope set                                 | subsets of seven consented scopes only; others refuse boot/token mint; consent required — see [`entra-setup.md`](entra-setup.md)        |
| `VITE_ALLOWED_EMAILS`                                                     | email allow-list for real auth                                         | comma-separated; supports `*@domain.com`                                                                                                |
| `VITE_DEV_BYPASS_AUTH`                                                    | skips sign-in entirely                                                 | `'true'` in `.env.example`. **Must be `'false'` in prod** — and note the name: `DEV_BYPASS_AUTH` (no `VITE_` prefix) is read by nothing |

> **`DATA_ENCRYPTION_KEY` is not recoverable from the database.** It encrypts
> `conversations.title` / `conversations.context`, the `users` and
> `auth_sessions` profile columns, and the `routines` prompt. A restored dump
> without it is ciphertext forever — so back the key up **somewhere other than
> the machine holding the data**, alongside `TOKEN_ENCRYPTION_KEY`. Starting the
> app with encrypted rows present and the key absent — or with the wrong key —
> is a deliberate refusal to serve rather than a return of empty conversations
> that the next write would overwrite, so a lost key shows up as an outage, not
> as silent data loss. Rotating it needs a re-encryption pass, not just a
> restart: the ciphertext carries a `v1.` version prefix so that pass can be
> lazy, but it has not been written yet.
>
> **What that refusal looks like on this VM**, because it is not a crash: the
> schema init is lazy, so the process starts, binds the port and stays
> `active`. The key check runs on the first database query, logs
> `[db] DATA_ENCRYPTION_KEY …` at error level, and is **not retried** — every
> request from then on fails with it until you restart. `systemctl is-active
hames-app` therefore says `active` on a deploy that serves nothing: verify by
> the log, never by the unit state.

> **Snapshot the database before the first boot with `DATA_ENCRYPTION_KEY`
> set.** That boot rewrites every existing `conversations` /
> `users` / `auth_sessions` / `routines` row in place, and there is no
> down-migration, no dry run and no decrypt-back script, so rolling the code
> back does not roll the data back. Reverting to an earlier build does **not**
> revert the rows; it produces a build that cannot read them. So:
>
> ```bash
> docker compose exec -T postgres pg_dump -U postgres hames > ~/hames-preencrypt.sql
> ```
>
> Keep that dump until you are satisfied, and keep the key somewhere else — a
> dump taken _after_ the cutover is worthless without it.

> **Redis has two paths.** The agentic one goes through the gateway's redis MCP
> server (configured in `configs/mcp-config.yaml`, no app env var). The direct
> one — `redis-direct.server.ts` — reads `REDIS_HOST_DIRECT` (falling back to
> `REDIS_HOST`), `REDIS_PORT`, `REDIS_PWD` (falling back to `REDIS_PASSWORD`)
> and `REDIS_SSL`. They default to `localhost:6379` with no password, which is
> right for this single-VM shape, but set `REDIS_PWD` if you password the
> instance. There is no `REDIS_URL`.

## 10. Operations

**Update / redeploy:**

```bash
test "$(id -u)" -ne 0 || exit 1
cd /opt/hames && ( umask 022; git pull )
( cd /opt/hames && pnpm install --frozen-lockfile )
( cd /opt/hames/app && pnpm build )
sudo systemctl restart hames-app
( cd /opt/hames && docker compose pull && docker compose up -d )   # only if the gateway image moved
# Only if docker/fetch-guard/ or configs/custom-catalog.yaml changed: build the
# gateway's two web servers, then recreate it. `up -d` alone does not make a
# running gateway read a changed catalog.
( cd /opt/hames &&
  docker build -t hames-mcp-fetch:local -f docker/fetch-guard/Dockerfile.fetch docker/fetch-guard &&
  docker build -t hames-mcp-web-search:local -f docker/fetch-guard/Dockerfile.web-search docker/fetch-guard &&
  docker compose up -d --no-deps --force-recreate mcp-gateway )
```

**Logs:** `journalctl -u hames-app` (UI) · `docker compose logs -f mcp-gateway` (gateway).

**Backups:** `scripts/backup-preview.sh` does this — `pg_dump` + `neo4j-admin
dump` + a forced Redis RDB into `backups/<timestamp>/`, verified, with 7-day
rotation and no cloud dependency. Cron line and a restore drill:
[`../PREVIEW.md` §9](../PREVIEW.md). Azure Disk snapshots of the three named
volumes (`neo4j_data`, `pg16_glibc_data`, `redis_data`) are the managed
alternative. These hold all conversations, the graph, and the Data Stash — and
note that neither path captures `AUTH_SESSION_SECRET` /
`TOKEN_ENCRYPTION_KEY`, which must be escrowed separately or the restored
`user_tokens` rows are undecryptable.

**Sandbox hygiene:** the startup reaper (#97) force-removes orphaned
`kg-sandbox=1` containers on boot; check with
`docker ps --filter label=kg-sandbox=1`. Manual reap:
`docker ps -aq --filter label=kg-sandbox=1 | xargs -r docker rm -f`.

## 11. Known gaps before this is "real prod"

- **Single instance, no HA.** In-memory run/sandbox state means no horizontal
  scale and a restart orphans in-flight runs. Externalizing that is #105 (+ a
  durable-run worker) and #78 (remote sandbox).
- **Secrets are file-based.** Upgrade path: Azure Key Vault → an
  `EnvironmentFile` populated at boot (VM managed identity), instead of a
  plaintext `app/.env` + `configs/mcp-config.yaml`.
- **Auth.** Confirm the Entra app registration is wired (#119) — tenant/client
  id + secret, a redirect URI registered for this host's domain, the delegated
  Graph scopes consented, `AUTH_SESSION_SECRET` set — and that
  `VITE_DEV_BYPASS_AUTH` is `'false'`. The Stack Auth keys this guide used to
  name (`STACK_SECRET_SERVER_KEY`, …) are no longer read by the app; see
  `app/.env.example`. Getting this wrong yields a deploy nobody can sign in to,
  or one anybody can.
- **Two supported run shapes.** Host `systemd` (this guide) or the `app` compose
  service (#197). The container shape has not yet been exercised on a real
  deployment — the `systemd` path is the one with mileage — but it is now the
  one that is fully wired: [`../PREVIEW.md`](../PREVIEW.md) carries the
  production overlay, env template, proxy and backups for it, and states which
  of its steps were rehearsed and which only a real VM can prove.

## 12. Azure niceties (optional)

- **Key Vault** for `ANTHROPIC_API_KEY` / DB passwords, fetched
  into the systemd `EnvironmentFile` via the VM's managed identity.
- **Azure Backup** on the data disk instead of hand-rolled volume dumps.
- **cloud-init / setup script** to make the box reproducible (steps 2–8 as a
  provisioning script) — worth doing once you've validated the manual path.
