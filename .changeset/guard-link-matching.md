---
"@hames-ai/harness-patterns": patch
---

The data-URL guard (`exfil-data-url`) now also rewrites a link that carries a long encoded blob when it is written protocol-relative (`//host/…`), with backslashes, with tabs or newlines inside the scheme or after it, or as a Markdown `[ref]://host/…` line. Text of the same shape (a UNC path or Bazel label with 64 or more plain characters after it) is wrapped in backticks like a long `https://` link. A divider line of slashes is left alone. The source-link exemption refuses a second link of any of these spellings.
