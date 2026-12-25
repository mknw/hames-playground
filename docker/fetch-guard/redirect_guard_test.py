"""The redirect rule, tested against a built image (#754).

Runs INSIDE the image with no network: a local web server answers for several
host names (``--add-host``, all loopback) and the image's server is driven over
MCP stdio, as the gateway drives it. ``scripts/check-fetch-redirects.sh`` starts
it; the argument is the server module the image runs.
"""

import asyncio
import contextlib
import io
import os
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, quote, urlsplit

import httpx
from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client

sys.path.insert(0, "/app")
import redirect_guard  # noqa: E402

PORT = 8000
SERVER = sys.argv[1]
TOOL = {"mcp_server_fetch": "fetch", "duckduckgo_mcp_server.server": "fetch_content"}[SERVER]
SEEN = []  # (host, path) of every request that reached the web server
FAILURES = []


class Site(BaseHTTPRequestHandler):
    def do_GET(self):
        host = self.headers["Host"].split(":")[0]
        url = urlsplit(self.path)
        SEEN.append((host, url.path))
        if url.path == "/go":
            return self.redirect(parse_qs(url.query)["to"][0])
        if url.path == "/robots.txt":
            if host == "c.test":
                return self.redirect(address("b.test", "/robots.txt"))
            return self.reply(404, "")
        self.reply(200, f"page served by {host}")

    def redirect(self, location):
        self.send_response(302)
        self.send_header("Location", location)
        self.send_header("Content-Length", "0")
        self.end_headers()

    def reply(self, status, body):
        self.send_response(status)
        self.send_header("Content-Type", "text/plain")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body.encode())

    def log_message(self, *args):
        pass


def address(host, path="/page"):
    return f"http://{host}:{PORT}{path}"


def chain(*hosts):
    """An address on hosts[0] that redirects along the rest, ending on a page."""
    target = address(hosts[-1])
    for host in reversed(hosts[:-1]):
        target = address(host, "/go?to=" + quote(target, safe=""))
    return target


async def call(url, env):
    server = StdioServerParameters(
        command=sys.executable, args=["/app/redirect_guard.py", SERVER], env=env
    )
    async with stdio_client(server) as (read, write):
        async with ClientSession(read, write) as session:
            await session.initialize()
            result = await session.call_tool(TOOL, {"url": url})
            return result.content[0].text


def check(name, ok, detail=""):
    print(("ok   " if ok else "FAIL ") + name)
    if not ok:
        FAILURES.append(f"{name}: {detail}")


def case(name, url, *, followed, value=None, says=redirect_guard.REFUSAL):
    SEEN.clear()
    env = {"PATH": os.environ["PATH"]}
    if value is not None:
        env["FETCH_REDIRECTS"] = value
    # A server that dies at start never answers: fail here, not at the job's cap.
    text = asyncio.run(asyncio.wait_for(call(url, env), 60))
    if followed:
        ok = "page served by" in text
    else:
        # Refused, and nothing reached any host but the one asked for.
        outside = {host for host, _ in SEEN} - {urlsplit(url).hostname}
        ok = says in text and not outside
    check(name, ok, f"seen={SEEN} text={text[:300]!r}")


def step(name, location, *, followed):
    request = httpx.Request("GET", "http://a.test/page")
    response = httpx.Response(301, headers={"Location": location}, request=request)
    try:
        target = str(httpx.AsyncClient()._build_redirect_request(request, response).url)
    except httpx.RequestError as error:
        target = str(error)
    check(name, target == (location if followed else redirect_guard.REFUSAL), target)


def main():
    httpd = ThreadingHTTPServer(("127.0.0.1", PORT), Site)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()

    case("another host is refused", chain("a.test", "b.test"), followed=False)
    case("a subdomain is refused", chain("a.test", "sub.a.test"), followed=False)
    case("another host behind www. is refused", chain("a.test", "www.b.test"), followed=False)
    case(
        "another host on a later hop is refused",
        chain("a.test", "a.test", "b.test"),
        followed=False,
    )
    case("the same host is followed", chain("a.test", "a.test"), followed=True)
    case("adding www. is followed", chain("a.test", "www.a.test"), followed=True)
    case("removing www. is followed", chain("www.a.test", "a.test"), followed=True)
    case("FETCH_REDIRECTS=any follows", chain("a.test", "b.test"), followed=True, value="any")
    case("another value still refuses", chain("a.test", "b.test"), followed=False, value="off")
    case("an empty value still refuses", chain("a.test", "b.test"), followed=False, value="")
    if TOOL == "fetch":
        # This server reads robots.txt first, through the same client.
        case(
            "a robots.txt redirect elsewhere is refused",
            address("c.test"),
            followed=False,
            says="Failed to fetch robots.txt",
        )

    # On httpx's own redirect step: no TLS server, second port or odd names here.
    redirect_guard.install()
    step("http to https on the same host is followed", "https://a.test/page", followed=True)
    step("another port on the same host is followed", "http://a.test:8443/page", followed=True)
    step("http to https on another host is refused", "https://b.test/page", followed=False)
    step("a scheme-relative redirect elsewhere is refused", "//b.test/page", followed=False)
    step("the asked host as userinfo is refused", "http://a.test@b.test/page", followed=False)
    step("only one leading www. is ignored", "http://www.www.a.test/page", followed=False)
    step("a host that only starts with w is refused", "http://wa.test/page", followed=False)
    step("the asked host as a prefix is refused", "http://a.test.b.test/page", followed=False)
    step("a numeric address is refused", "http://169.254.169.254/page", followed=False)

    # An unrecognised value is ignored, and the operator is told on stderr.
    for value, noted in [("Any", True), ("off", True), ("any", False), ("", False), (None, False)]:
        os.environ.pop("FETCH_REDIRECTS", None)
        if value is not None:
            os.environ["FETCH_REDIRECTS"] = value
        httpx.AsyncClient._build_redirect_request = redirect_guard._build_redirect
        stderr = io.StringIO()
        with contextlib.redirect_stderr(stderr):
            redirect_guard.install()
        said = "is ignored" in stderr.getvalue() and "restricted" in stderr.getvalue()
        check(
            f"FETCH_REDIRECTS={value!r} {'is' if noted else 'is not'} reported",
            said == noted,
            stderr.getvalue(),
        )
        held = httpx.AsyncClient._build_redirect_request is not redirect_guard._build_redirect
        check(
            f"FETCH_REDIRECTS={value!r} {'follows' if value == 'any' else 'refuses'}",
            held == (value != "any"),
        )
    os.environ.pop("FETCH_REDIRECTS", None)

    httpd.shutdown()
    if FAILURES:
        print("\n".join(FAILURES))
        sys.exit(1)


if __name__ == "__main__":
    main()
