#!/usr/bin/env bash
# Builds the two guarded MCP web images and runs the redirect rule's test inside
# each one, with no network (#754). `--mutations` then breaks the guard on
# purpose and fails unless the test turns red. DOCKER=podman works too.
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
dir=$root/docker/fetch-guard
docker=${DOCKER:-docker}
hosts=()
for host in a.test www.a.test sub.a.test b.test www.b.test c.test; do
  hosts+=(--add-host "$host:127.0.0.1")
done

run_test() { # NAME SERVER_MODULE [docker run argument...]
  local name=$1 module=$2
  shift 2
  "$docker" run --rm --network none "${hosts[@]}" \
    -v "$dir/redirect_guard_test.py:/test/redirect_guard_test.py:ro" "$@" \
    --entrypoint python "hames-mcp-$name:local" /test/redirect_guard_test.py "$module"
}

servers=(fetch:mcp_server_fetch web-search:duckduckgo_mcp_server.server)
for pair in "${servers[@]}"; do
  name=${pair%%:*} module=${pair#*:}
  echo "== $name"
  "$docker" build --quiet -t "hames-mcp-$name:local" -f "$dir/Dockerfile.$name" "$dir" >/dev/null
  run_test "$name" "$module"
done

[[ ${1:-} == --mutations ]] || exit 0

scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
mutate() { # LABEL SED_EXPRESSION
  local pair
  sed "$2" "$dir/redirect_guard.py" >"$scratch/redirect_guard.py"
  if cmp -s "$dir/redirect_guard.py" "$scratch/redirect_guard.py"; then
    echo "mutation '$1' changed nothing" >&2
    exit 1
  fi
  for pair in "${servers[@]}"; do
    if run_test "${pair%%:*}" "${pair#*:}" \
      -v "$scratch/redirect_guard.py:/app/redirect_guard.py:ro" >"$scratch/out" 2>&1; then
      echo "mutation '$1' SURVIVED in ${pair%%:*}" >&2
      exit 1
    fi
    grep -q '^FAIL ' "$scratch/out" || {
      echo "mutation '$1' broke the run instead of failing a case:" >&2
      cat "$scratch/out" >&2
      exit 1
    }
    echo "mutation '$1' is caught in ${pair%%:*}: $(grep -c '^FAIL ' "$scratch/out") case(s) red"
  done
}

mutate 'never refuses' 's/if _bare_host(target.url) != _bare_host(request.url):/if False:/'
mutate 'first hop only' 's/if _bare_host(target.url)/if not response.history and _bare_host(target.url)/'
mutate 'only the same scheme is held' 's/!= _bare_host(request.url):/!= _bare_host(request.url) and target.url.scheme == request.url.scheme:/'
mutate 'www not ignored' 's/return url.raw_host.removeprefix(b"www.")/return url.raw_host/'
mutate 'switch ignored' 's/^    if value != "any":/    if value != "never":/'
mutate 'any value opens' 's/^    if value != "any":/    if not value:/'
mutate 'ignored value stays quiet' 's/^    if value and value != "any":/    if False:/'
