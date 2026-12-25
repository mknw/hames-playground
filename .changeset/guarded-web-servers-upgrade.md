---
"@hames-ai/agents": patch
---

Upgrade note for the reference stack (#754): the gateway's `fetch` and `web_search` servers now run from images built on the host, with redirects held to the requested host. After the upgrade, build both images (`make mcp-images`) and recreate `mcp-gateway`. `docker compose up -d` alone does not recreate it: a running gateway keeps its old catalog and the old, unguarded servers, and a restart before the build leaves it with no `fetch` or `web_search` tool. Steps: `docs/deployment/app-upgrade.md`, `docs/deployment/azure-vm.md`.
