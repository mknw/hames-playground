---
"@hames-ai/agents": patch
---

`general-next` declares its `web` tool namespace only when a web tool is offered, so a gateway without `fetch` and `web_search`, with Exa off, no longer fails every turn.
