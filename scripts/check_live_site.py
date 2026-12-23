#!/usr/bin/env python3
"""Check that a published copy of the E-Agent site is the build that was exported.

    python scripts/check_live_site.py https://enzyme.impf.ai/ --https --cloudflare --wait 600
    python scripts/check_live_site.py https://psknlr.github.io/E-Agent/ --https

It reads the exported site (``--site``, default ``dist/enzyme-impf``, written by
``scripts/export_site.py``) and asks the address for the same files. What it
looks at, and why:

* the page: its title and every ``?v=`` cache-buster of the exported
  ``index.html`` must be in what is served. The HTML is not compared byte for
  byte, because an edge may add to a page (Cloudflare's web analytics adds a
  script);
* every other file at the top of the site (scripts, styles, the evidence bundle,
  the JSON the page reads), byte for byte;
* the compute engine: every file its manifest names, against the SHA-256 the
  manifest gives, and the WebAssembly served as ``application/wasm``, which a
  browser requires;
* with ``--https``: the page carries Strict-Transport-Security, and the plain
  http address is sent on to https with a permanent redirect.

``--wait SECONDS`` keeps asking, for up to that long in all, while the address
does not serve the export yet: a new custom domain takes a few minutes to get
its DNS record and certificate, and for a short while after a deployment an edge
can still answer with the previous version of the page or of a file. Without it,
everything is asked for once.

Exit status: 0, everything served is what was exported; 1, something served is
wrong; 2, it could not be checked, because the address answered a script with a
bot challenge instead of the page (the site may be fine); 3, the address did not
answer as the page within ``--wait`` (a name or certificate that is not ready).
"""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
USER_AGENT = "eagent-site-check/1"
#: Files of an export that a host reads but does not publish (or that only one host wants).
NOT_PUBLISHED = frozenset({"index.html", "_headers", "_redirects", "CNAME", ".assetsignore"})
RETRY_SECONDS = 15


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """Hand a 3xx answer back as it is, so that a redirect can be looked at."""

    def redirect_request(self, *args, **kwargs):
        return None


def request(url: str, *, method: str = "GET", follow: bool = True, timeout: int = 60):
    """(status, lower-cased headers, body). The TLS certificate is always verified."""
    opener = urllib.request.build_opener() if follow else urllib.request.build_opener(_NoRedirect)
    req = urllib.request.Request(url, method=method, headers={"User-Agent": USER_AGENT, "Accept-Encoding": "identity"})
    try:
        with opener.open(req, timeout=timeout) as response:
            return response.status, {k.lower(): v for k, v in response.headers.items()}, response.read()
    except urllib.error.HTTPError as error:
        return error.code, {k.lower(): v for k, v in error.headers.items()}, error.read() if method != "HEAD" else b""


def challenged(status: int, headers: dict[str, str], body: bytes) -> bool:
    """A bot challenge (Cloudflare's, say) answered to a script in place of the page."""
    if status not in (403, 429, 503):
        return False
    if "cf-mitigated" in headers:
        return True
    return headers.get("server", "").lower().startswith("cloudflare") and b"challenge" in body[:50000].lower()


def wait_for_page(base: str, *, deadline: float, cloudflare: bool, tokens: list[str], sleep, clock):
    """Ask for the page until it answers 200 (from Cloudflare, with ``cloudflare``) with every ``?v=`` of ``tokens``,
    or the ``deadline`` passes.

    Returns (status, headers, body, problem). A page that still lacks a token at the deadline is returned as it is,
    for the report to name; ``status`` is None when no page ever answered, and ``problem`` is "challenge" when it
    answered a bot challenge, which asking again does not change.
    """
    last = "no answer"
    other_build = None
    while True:
        try:
            status, headers, body = request(base)
            if status == 200 and (not cloudflare or headers.get("server", "").lower().startswith("cloudflare")):
                if all(f"?v={token}".encode() in body for token in tokens):
                    return status, headers, body, ""
                other_build = (status, headers, body, "")
                last = "it still serves another build"
            elif challenged(status, headers, body):
                return status, headers, body, "challenge"
            else:
                last = f"HTTP {status}" + (f" from {headers['server']}" if headers.get("server") else "")
        except (OSError, ValueError) as error:  # URLError, ssl.SSLError and timeouts are OSErrors
            last = f"{type(error).__name__}: {error}"
        if clock() >= deadline:
            return other_build or (None, {}, b"", last)
        print(f"  waiting for {base} ({last})", file=sys.stderr)
        sleep(RETRY_SECONDS)


def fetch_exported(url: str, is_exported, *, deadline: float, sleep, clock):
    """(status, headers, body) of ``url``, asked again until ``is_exported(status, body)`` or the ``deadline``.

    Just after a deployment an edge can still answer with the previous version of a file. A request that fails
    outright is made again too; past the deadline its error is raised.
    """
    while True:
        try:
            status, headers, body = request(url)
            if is_exported(status, body) or clock() >= deadline:
                return status, headers, body
        except (OSError, ValueError):
            if clock() >= deadline:
                raise
        print(f"  waiting for {url} to be what was exported", file=sys.stderr)
        sleep(RETRY_SECONDS)


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def check(base: str, site: Path, *, https: bool = False, cloudflare: bool = False, wait: float = 0,
          sleep=time.sleep, clock=time.monotonic) -> tuple[int, list[str]]:
    """Compare what ``base`` serves with the exported ``site``. Returns (exit status, report lines)."""
    lines: list[str] = []
    failures = 0

    def ok(text: str) -> None:
        lines.append(f"  ok    {text}")

    def fail(text: str) -> None:
        nonlocal failures
        failures += 1
        lines.append(f"  FAIL  {text}")

    index_path = site / "index.html"
    if not index_path.is_file():
        return 1, [f"  FAIL  {index_path} does not exist: export the site first (scripts/export_site.py)"]
    base = base.rstrip("/") + "/"
    index = index_path.read_text(encoding="utf-8")
    tokens = sorted(set(re.findall(r"\?v=([0-9A-Za-z._-]+)", index)))
    deadline = clock() + wait  # one budget for the page and every file

    status, headers, body, problem = wait_for_page(base, deadline=deadline, cloudflare=cloudflare, tokens=tokens,
                                                   sleep=sleep, clock=clock)
    if problem == "challenge":
        return 2, [f"  ----  {base} answered a bot challenge (HTTP {status}) to this script, not the page: the files could not be checked from here"]
    if status is None:
        return 3, [f"  ----  {base} did not answer as the page within {wait:g} s ({problem})"]

    # the page
    page = body.decode("utf-8", "replace")
    found = re.search(r"<title>(.*?)</title>", index, re.S)
    if found and found.group(1).strip() in page:
        ok(f"the page is served: {found.group(1).strip()}")
    else:
        fail("the page served does not carry the exported page's title")
    stale = [token for token in tokens if f"?v={token}" not in page]
    if not tokens:
        fail("the exported index.html has no ?v= cache-buster to look for")
    elif stale:
        fail(f"the page served does not carry the exported cache-buster {', '.join(stale)}: it is another build")
    else:
        ok(f"the page carries the exported cache-buster {', '.join(tokens)}")
    if cloudflare:  # (the wait above accepts no other server)
        ok("served by Cloudflare")

    # https
    if https:
        parts = urllib.parse.urlsplit(base)
        if parts.scheme != "https":
            fail(f"--https asks for an https address, and {base} is not one")
        else:
            if "strict-transport-security" in headers:
                ok(f"Strict-Transport-Security: {headers['strict-transport-security']}")
            else:
                fail("the page carries no Strict-Transport-Security header")
            plain = f"http://{parts.netloc}{parts.path}"
            try:
                code, redirected, _ = request(plain, follow=False)
                location = redirected.get("location", "")
                if code in (301, 308) and location.startswith(f"https://{parts.netloc}"):
                    ok(f"{plain} is sent on to https with a permanent redirect ({code})")
                else:
                    fail(f"{plain} answers {code}{' to ' + location if location else ''}, not a permanent redirect to https")
            except (OSError, ValueError) as error:
                fail(f"{plain} could not be asked: {error}")

    # the files at the top of the site, byte for byte
    names = sorted(p.name for p in site.iterdir() if p.is_file() and p.name not in NOT_PUBLISHED)
    wrong = 0
    for name in names:
        want = (site / name).read_bytes()
        code, _, got = fetch_exported(base + urllib.parse.quote(name), lambda code, got: code == 200 and got == want,
                                      deadline=deadline, sleep=sleep, clock=clock)
        if code != 200:
            fail(f"{name}: HTTP {code}")
            wrong += 1
        elif got != want:
            fail(f"{name}: not what was exported (served {sha256(got)[:12]}, exported {sha256(want)[:12]})")
            wrong += 1
    if names and not wrong:
        ok(f"{len(names)} files at the top of the site are byte for byte what was exported")

    # the compute engine
    manifest_path = site / "engine" / "manifest.json"
    if manifest_path.is_file():
        files = json.loads(manifest_path.read_text(encoding="utf-8")).get("files", {})
        wrong = 0
        wasm_type = ""
        for name, meta in sorted(files.items()):
            code, got_headers, got = fetch_exported(
                base + "engine/" + urllib.parse.quote(name), lambda code, got: code == 200 and sha256(got) == meta["sha256"],
                deadline=deadline, sleep=sleep, clock=clock)
            if code != 200:
                fail(f"engine/{name}: HTTP {code}")
                wrong += 1
            elif sha256(got) != meta["sha256"]:
                fail(f"engine/{name}: not the file the engine manifest names (served {sha256(got)[:12]}, manifest {meta['sha256'][:12]})")
                wrong += 1
            if name.endswith(".wasm"):
                wasm_type = got_headers.get("content-type", "")
        if files and not wrong:
            ok(f"{len(files)} compute engine files match the SHA-256 of the engine manifest")
        if any(name.endswith(".wasm") for name in files):
            if wasm_type.split(";")[0].strip().lower() == "application/wasm":
                ok(f"the WebAssembly is served as {wasm_type}")
            else:
                fail(f"the WebAssembly is served as {wasm_type or 'no type'}, and a browser requires application/wasm")
    else:
        ok("the exported site carries no compute engine (exported without it)")

    return (1 if failures else 0), lines


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("url", help="the address the site is published at, e.g. https://enzyme.impf.ai/")
    parser.add_argument("--site", default="dist/enzyme-impf", help="the exported site to compare with (default dist/enzyme-impf)")
    parser.add_argument("--wait", type=float, default=0, metavar="SECONDS", help="keep asking this long while the address does not serve the export yet")
    parser.add_argument("--https", action="store_true", help="also require Strict-Transport-Security and an http -> https redirect")
    parser.add_argument("--cloudflare", action="store_true", help="also require the page to be served by Cloudflare")
    args = parser.parse_args(argv)
    if urllib.parse.urlsplit(args.url).scheme not in ("http", "https"):
        parser.error("the address must start with http:// or https://")
    site = Path(args.site)
    if not site.is_absolute():
        site = ROOT / site
    status, lines = check(args.url, site, https=args.https, cloudflare=args.cloudflare, wait=args.wait)
    print(f"{args.url} against {site}")
    print("\n".join(lines))
    verdict = {0: "passed: the address serves what was exported", 1: "FAILED: something served is not what was exported",
               2: "could not be checked: the address challenged this script", 3: "FAILED: the address did not answer"}[status]
    print(verdict)
    return status


if __name__ == "__main__":
    raise SystemExit(main())
