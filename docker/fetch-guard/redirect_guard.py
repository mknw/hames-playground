"""Run an MCP web server with its redirects held to the requested host (#754).

The egress gate judges the address a fetch tool is given, before the call. A
server that follows a redirect then contacts an address nothing judged. This
module is the image's entrypoint: it narrows httpx's redirect step, then runs the
server module named by its first argument.

A redirect is followed when it keeps the host, or only adds or removes a leading
``www.``; the scheme and port may change. Any other host is refused, at every
hop, without naming it. ``FETCH_REDIRECTS=any`` follows every redirect again;
unset, or any other value, keeps the refusal (a value that is neither empty nor
``any`` is reported on stderr).

It is the entrypoint rather than a start-up hook so that it fails closed: an
httpx without the method patched here stops the server instead of serving
unguarded. An httpx that keeps the method but stops calling it, or a server that
fetches with another client, is NOT stopped: before moving an upstream digest,
check which client it fetches with and run ``scripts/check-fetch-redirects.sh``.
"""

import os
import runpy
import sys

import httpx

REFUSAL = "redirect to a different host refused"

_build_redirect = httpx.AsyncClient._build_redirect_request


def _bare_host(url):
    return url.raw_host.removeprefix(b"www.")


def _build_same_host_redirect(client, request, response):
    target = _build_redirect(client, request, response)
    if _bare_host(target.url) != _bare_host(request.url):
        raise httpx.RequestError(REFUSAL, request=request)
    return target


def install():
    value = os.environ.get("FETCH_REDIRECTS", "").strip()
    if value and value != "any":
        # stderr, never stdout: stdout is the MCP channel.
        print(
            f"FETCH_REDIRECTS={value!r} is ignored: only 'any' counts, redirects stay restricted",
            file=sys.stderr,
        )
    if value != "any":
        httpx.AsyncClient._build_redirect_request = _build_same_host_redirect


if __name__ == "__main__":
    server = sys.argv.pop(1)
    install()
    runpy.run_module(server, run_name="__main__", alter_sys=True)
