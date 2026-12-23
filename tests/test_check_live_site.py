"""The live-site check says whether an address serves the build that was exported, and says so truthfully."""

from __future__ import annotations

import hashlib
import importlib.util
import json
import shutil
import ssl
import subprocess
import threading
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
_spec = importlib.util.spec_from_file_location("check_live_site", ROOT / "scripts" / "check_live_site.py")
live = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(live)

BASE = "https://enzyme.example/"
TOKEN = "20261219-test1"
WASM = b"\x00asm\x01\x00\x00\x00 the engine"
ZIP = b"PK engine project"


def sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


@pytest.fixture
def site(tmp_path):
    """An exported site: a page with a title and a cache-buster, a few files, and an engine with its manifest."""
    out = tmp_path / "enzyme-impf"
    (out / "engine" / "pyodide").mkdir(parents=True)
    files = {
        "index.html": f'<!doctype html><title>E-Agent · Test</title><script src="./app.js?v={TOKEN}"></script>'
                      f'<link rel="stylesheet" href="./styles.css?v={TOKEN}">'.encode(),
        "app.js": b"console.log('app');",
        "styles.css": b"body{}",
        "config.json": b'{"backend_url": ""}\n',
        "reference-data.json": b'{"schema_version": 1}',
        "_headers": b"/*\n  X-Frame-Options: SAMEORIGIN\n",
        "CNAME": b"enzyme.example\n",
        "engine/eagent-project.zip": ZIP,
        "engine/pyodide/pyodide.asm.wasm": WASM,
    }
    for name, data in files.items():
        (out / name).write_bytes(data)
    manifest = {"files": {"eagent-project.zip": {"bytes": len(ZIP), "sha256": sha(ZIP)},
                          "pyodide/pyodide.asm.wasm": {"bytes": len(WASM), "sha256": sha(WASM)}}}
    (out / "engine" / "manifest.json").write_text(json.dumps(manifest))
    return out


def routes_for(site: Path, base: str = BASE, *, https: bool = True) -> dict[str, tuple[int, dict, bytes]]:
    """What a correct host answers for this export: every file (but the ones a host does not publish)."""
    table: dict[str, tuple[int, dict, bytes]] = {}
    for path in sorted(p for p in site.rglob("*") if p.is_file()):
        rel = path.relative_to(site).as_posix()
        if rel in live.NOT_PUBLISHED:
            continue
        kind = "application/wasm" if rel.endswith(".wasm") else "application/octet-stream"
        table[base + rel] = (200, {"content-type": kind, "server": "cloudflare"}, path.read_bytes())
    page = {"content-type": "text/html", "server": "cloudflare"}
    if https:
        page["strict-transport-security"] = "max-age=86400"
    table[base] = (200, page, (site / "index.html").read_bytes())
    if https:
        plain = "http://" + base[len("https://"):]
        table[plain] = (301, {"location": base, "server": "cloudflare"}, b"")
    return table


def fake(table, log=None):
    def request(url, *, method="GET", follow=True, timeout=60):
        if log is not None:
            log.append((method, url, follow))
        return table.get(url, (404, {"server": "cloudflare"}, b"Not found"))
    return request


class Clock:
    def __init__(self):
        self.now = 0.0
        self.slept: list[float] = []

    def __call__(self):
        return self.now

    def sleep(self, seconds):
        self.slept.append(seconds)
        self.now += seconds


def run(monkeypatch, site, table, **options):
    monkeypatch.setattr(live, "request", fake(table))
    clock = Clock()
    status, lines = live.check(options.pop("base", BASE), site, sleep=clock.sleep, clock=clock, **options)
    return status, "\n".join(lines), clock


class TestWhatItAccepts:
    def test_a_host_that_serves_the_export_passes_every_check(self, monkeypatch, site):
        status, report, _ = run(monkeypatch, site, routes_for(site), https=True, cloudflare=True)
        assert status == 0, report
        assert "FAIL" not in report
        for expected in ("the page is served: E-Agent · Test", f"cache-buster {TOKEN}", "served by Cloudflare",
                         "Strict-Transport-Security: max-age=86400", "permanent redirect (301)",
                         "4 files at the top of the site are byte for byte", "2 compute engine files match",
                         "the WebAssembly is served as application/wasm"):
            assert expected in report, expected

    def test_files_a_host_does_not_publish_are_not_asked_for(self, monkeypatch, site):
        log: list = []
        monkeypatch.setattr(live, "request", fake(routes_for(site), log))
        live.check(BASE, site, https=True)
        asked = {url for _, url, _ in log}
        assert BASE + "_headers" not in asked and BASE + "CNAME" not in asked and BASE + "index.html" not in asked
        assert BASE + "app.js" in asked and BASE + "engine/pyodide/pyodide.asm.wasm" in asked

    def test_an_edge_that_adds_to_the_page_does_not_fail_it(self, monkeypatch, site):
        table = routes_for(site)
        status, headers, body = table[BASE]
        table[BASE] = (status, headers, body + b'<script src="https://static.cloudflareinsights.com/beacon.min.js"></script>')
        status, report, _ = run(monkeypatch, site, table, https=True)
        assert status == 0, report

    def test_a_site_exported_without_the_engine_is_checked_without_it(self, monkeypatch, site):
        for path in (site / "engine").rglob("*"):
            if path.is_file():
                path.unlink()
        table = {url: row for url, row in routes_for(site).items() if "/engine/" not in url}
        status, report, _ = run(monkeypatch, site, table)
        assert status == 0, report
        assert "exported without it" in report

    def test_a_site_without_https_needs_none_unless_asked(self, monkeypatch, site):
        status, report, _ = run(monkeypatch, site, routes_for(site, https=False))
        assert status == 0, report
        assert "Strict-Transport-Security" not in report


class TestWhatItRefuses:
    def test_a_script_that_is_not_what_was_exported_names_the_file_and_both_hashes(self, monkeypatch, site):
        table = routes_for(site)
        served, exported = b"console.log('another build');", (site / "app.js").read_bytes()
        status, headers, _ = table[BASE + "app.js"]
        table[BASE + "app.js"] = (status, headers, served)
        code, report, _ = run(monkeypatch, site, table)
        assert code == 1
        assert f"FAIL  app.js: not what was exported (served {sha(served)[:12]}, exported {sha(exported)[:12]})" in report
        assert "4 files at the top" not in report, "a file that differs is not reported as matching"

    def test_a_file_of_the_same_size_with_other_bytes_fails(self, monkeypatch, site):
        table = routes_for(site)
        exported = (site / "app.js").read_bytes()
        served = exported[:-2] + b"X;"
        assert len(served) == len(exported) and served != exported
        status, headers, _ = table[BASE + "app.js"]
        table[BASE + "app.js"] = (status, headers, served)
        code, report, _ = run(monkeypatch, site, table)
        assert code == 1 and "FAIL  app.js: not what was exported" in report

    def test_a_file_the_host_does_not_have_is_a_failure(self, monkeypatch, site):
        table = routes_for(site)
        del table[BASE + "styles.css"]
        code, report, _ = run(monkeypatch, site, table)
        assert code == 1
        assert "FAIL  styles.css: HTTP 404" in report

    def test_a_page_of_another_build_is_named_as_one(self, monkeypatch, site):
        table = routes_for(site)
        status, headers, body = table[BASE]
        table[BASE] = (status, headers, body.replace(TOKEN.encode(), b"20250101-old1"))
        code, report, _ = run(monkeypatch, site, table, https=True)
        assert code == 1
        assert f"does not carry the exported cache-buster {TOKEN}: it is another build" in report

    def test_a_page_with_another_title_fails(self, monkeypatch, site):
        table = routes_for(site)
        status, headers, body = table[BASE]
        table[BASE] = (status, headers, body.replace("E-Agent · Test".encode(), b"Something else"))
        code, report, _ = run(monkeypatch, site, table)
        assert code == 1 and "does not carry the exported page's title" in report

    def test_an_index_without_a_cache_buster_cannot_be_checked_against_one(self, monkeypatch, site):
        (site / "index.html").write_text("<!doctype html><title>E-Agent · Test</title>")
        table = routes_for(site)
        code, report, _ = run(monkeypatch, site, table)
        assert code == 1 and "has no ?v= cache-buster to look for" in report

    def test_an_engine_file_that_is_not_the_one_the_manifest_names_fails(self, monkeypatch, site):
        table = routes_for(site)
        status, headers, _ = table[BASE + "engine/eagent-project.zip"]
        table[BASE + "engine/eagent-project.zip"] = (status, headers, ZIP + b"!")
        code, report, _ = run(monkeypatch, site, table)
        assert code == 1
        assert "FAIL  engine/eagent-project.zip: not the file the engine manifest names" in report
        assert "2 compute engine files match" not in report

    def test_a_missing_engine_file_fails(self, monkeypatch, site):
        table = routes_for(site)
        del table[BASE + "engine/pyodide/pyodide.asm.wasm"]
        code, report, _ = run(monkeypatch, site, table)
        assert code == 1 and "FAIL  engine/pyodide/pyodide.asm.wasm: HTTP 404" in report

    @pytest.mark.parametrize("kind", ["application/octet-stream", "text/plain; charset=utf-8", ""])
    def test_webassembly_served_as_anything_but_wasm_fails(self, monkeypatch, site, kind):
        table = routes_for(site)
        status, headers, body = table[BASE + "engine/pyodide/pyodide.asm.wasm"]
        table[BASE + "engine/pyodide/pyodide.asm.wasm"] = (status, {**headers, "content-type": kind}, body)
        code, report, _ = run(monkeypatch, site, table)
        assert code == 1
        assert "a browser requires application/wasm" in report

    def test_wasm_with_a_charset_parameter_is_still_wasm(self, monkeypatch, site):
        table = routes_for(site)
        status, headers, body = table[BASE + "engine/pyodide/pyodide.asm.wasm"]
        table[BASE + "engine/pyodide/pyodide.asm.wasm"] = (status, {**headers, "content-type": "Application/WASM; x=y"}, body)
        assert run(monkeypatch, site, table)[0] == 0

    def test_a_page_from_another_server_is_not_accepted_when_cloudflare_is_asked_for(self, monkeypatch, site):
        table = routes_for(site)
        status, headers, body = table[BASE]
        table[BASE] = (status, {**headers, "server": "GitHub.com"}, body)
        code, report, _ = run(monkeypatch, site, table, cloudflare=True)
        assert code == 3 and "HTTP 200 from GitHub.com" in report
        assert run(monkeypatch, site, table, cloudflare=False)[0] == 0, "without --cloudflare any server will do"

    def test_https_rules_need_an_https_address(self, monkeypatch, site):
        base = "http://127.0.0.1:9/"
        code, report, _ = run(monkeypatch, site, routes_for(site, base, https=False), base=base, https=True)
        assert code == 1 and "--https asks for an https address" in report

    def test_a_page_without_hsts_fails_under_https(self, monkeypatch, site):
        table = routes_for(site)
        status, headers, body = table[BASE]
        table[BASE] = (status, {k: v for k, v in headers.items() if k != "strict-transport-security"}, body)
        code, report, _ = run(monkeypatch, site, table, https=True)
        assert code == 1 and "no Strict-Transport-Security header" in report

    @pytest.mark.parametrize("answer", [
        (302, {"location": BASE}, b""),                     # temporary
        (301, {"location": "http://enzyme.example/"}, b""),  # to itself
        (301, {"location": "https://elsewhere.example/"}, b""),
        (200, {}, b"<html>served over http</html>"),
        (404, {}, b""),
    ])
    def test_plain_http_must_be_sent_to_https_for_good_and_to_the_same_host(self, monkeypatch, site, answer):
        table = routes_for(site)
        table["http://enzyme.example/"] = answer
        code, report, _ = run(monkeypatch, site, table, https=True)
        assert code == 1
        assert "not a permanent redirect to https" in report

    def test_the_http_check_does_not_follow_the_redirect(self, monkeypatch, site):
        log: list = []
        monkeypatch.setattr(live, "request", fake(routes_for(site), log))
        live.check(BASE, site, https=True)
        assert [follow for method, url, follow in log if url.startswith("http://")] == [False]


class TestWaitingAndGivingUp:
    def test_it_asks_again_until_the_page_answers_and_then_checks_it(self, monkeypatch, site):
        table = routes_for(site)
        answers = iter([(503, {"server": "cloudflare"}, b"not yet"), (404, {"server": "other"}, b"")])
        good = table[BASE]
        calls = {"n": 0}

        def request(url, *, method="GET", follow=True, timeout=60):
            if url == BASE:
                calls["n"] += 1
                if calls["n"] <= 2:
                    return next(answers)
                return good
            return table.get(url, (404, {}, b""))

        monkeypatch.setattr(live, "request", request)
        clock = Clock()
        status, lines = live.check(BASE, site, https=True, wait=600, sleep=clock.sleep, clock=clock)
        assert status == 0, "\n".join(lines)
        assert clock.slept == [15, 15]

    def test_a_name_that_never_answers_is_a_failure_after_the_wait_and_says_why(self, monkeypatch, site):
        def request(url, **kwargs):
            raise OSError("Name or service not known")

        monkeypatch.setattr(live, "request", request)
        clock = Clock()
        status, lines = live.check(BASE, site, wait=40, sleep=clock.sleep, clock=clock)
        assert status == 3
        assert "did not answer as the page within 40 s" in lines[0] and "Name or service not known" in lines[0]
        assert clock.slept == [15, 15, 15], "it asked at 0, 15, 30 and 45 s of a 40 s wait"

    def test_without_a_wait_it_asks_once(self, monkeypatch, site):
        calls = []

        def request(url, **kwargs):
            calls.append(url)
            raise OSError("refused")

        monkeypatch.setattr(live, "request", request)
        clock = Clock()
        assert live.check(BASE, site, sleep=clock.sleep, clock=clock)[0] == 3
        assert calls == [BASE] and clock.slept == []

    def test_cloudflare_is_waited_for_when_another_server_answers_first(self, monkeypatch, site):
        table = routes_for(site)
        good = table[BASE]
        calls = {"n": 0}

        def request(url, *, method="GET", follow=True, timeout=60):
            if url == BASE:
                calls["n"] += 1
                if calls["n"] == 1:
                    return 200, {"server": "GitHub.com"}, b"the old page"
            return table.get(url, (404, {}, b"")) if url != BASE else good

        monkeypatch.setattr(live, "request", request)
        clock = Clock()
        status, lines = live.check(BASE, site, cloudflare=True, wait=600, sleep=clock.sleep, clock=clock)
        assert status == 0, "\n".join(lines)
        assert clock.slept == [15]

    def test_a_bot_challenge_is_reported_at_once_and_is_not_a_verdict_on_the_site(self, monkeypatch, site):
        calls = []

        def request(url, **kwargs):
            calls.append(url)
            return 403, {"server": "cloudflare", "cf-mitigated": "challenge"}, b"<html>Just a moment...</html>"

        monkeypatch.setattr(live, "request", request)
        clock = Clock()
        status, lines = live.check(BASE, site, wait=600, sleep=clock.sleep, clock=clock)
        assert status == 2
        assert "bot challenge" in lines[0]
        assert clock.slept == [] and calls == [BASE], "asking again does not pass a challenge"

    @pytest.mark.parametrize("code,headers,body,expected", [
        (403, {"cf-mitigated": "challenge"}, b"", True),
        (429, {"server": "cloudflare"}, b"<title>Attention Required</title> complete the Challenge", True),
        (503, {"server": "Cloudflare"}, b"Checking your browser: challenge", True),
        (403, {"server": "cloudflare"}, b"Forbidden", False),
        (403, {"server": "nginx"}, b"challenge", False),
        (200, {"cf-mitigated": "challenge"}, b"", False),
        (404, {"server": "cloudflare"}, b"challenge", False),
    ])
    def test_what_counts_as_a_challenge(self, code, headers, body, expected):
        assert live.challenged(code, headers, body) is expected

    def test_a_missing_export_is_said_to_be_missing(self, monkeypatch, tmp_path):
        monkeypatch.setattr(live, "request", fake({}))
        status, lines = live.check(BASE, tmp_path / "nowhere")
        assert status == 1 and "export the site first" in lines[0]


def settling(table, before: dict, *, times: int = 1):
    """A host just after a deployment: each address in ``before`` answers that for its first ``times`` requests."""
    asked: list[str] = []

    def request(url, *, method="GET", follow=True, timeout=60):
        asked.append(url)
        if url in before and asked.count(url) <= times:
            if isinstance(before[url], Exception):
                raise before[url]
            return before[url]
        return table.get(url, (404, {"server": "cloudflare"}, b"Not found"))

    return request, asked


def previous(table, url):
    """The previous version of what ``url`` serves: the same answer, other bytes (and an older cache-buster)."""
    status, headers, body = table[url]
    return status, headers, body.replace(TOKEN.encode(), b"20250101-old1") if url == BASE else b"previous " + body


def check_settling(monkeypatch, site, request, **options):
    monkeypatch.setattr(live, "request", request)
    clock = Clock()
    status, lines = live.check(BASE, site, sleep=clock.sleep, clock=clock, **options)
    return status, "\n".join(lines), clock


class TestRightAfterADeployment:
    """An edge can still answer with the previous version for a short while: that is waited out, not reported."""

    @pytest.mark.parametrize("name", ["app.js", "engine/eagent-project.zip"])
    def test_a_file_still_of_the_previous_version_is_asked_for_again(self, monkeypatch, site, name):
        table = routes_for(site)
        request, asked = settling(table, {BASE + name: previous(table, BASE + name)})
        status, report, clock = check_settling(monkeypatch, site, request, https=True, cloudflare=True, wait=600)
        assert status == 0, report
        assert "FAIL" not in report
        assert clock.slept == [15] and asked.count(BASE + name) == 2
        assert asked.count(BASE + "styles.css") == 1, "a file that is right is asked for once"

    def test_without_a_wait_a_previous_version_fails_at_once(self, monkeypatch, site):
        table = routes_for(site)
        request, asked = settling(table, {BASE + "app.js": previous(table, BASE + "app.js")})
        status, report, clock = check_settling(monkeypatch, site, request)
        assert status == 1 and "FAIL  app.js: not what was exported" in report
        assert clock.slept == [] and asked.count(BASE + "app.js") == 1

    def test_a_page_still_of_the_previous_build_is_waited_for(self, monkeypatch, site):
        table = routes_for(site)
        request, asked = settling(table, {BASE: previous(table, BASE)})
        status, report, clock = check_settling(monkeypatch, site, request, https=True, cloudflare=True, wait=600)
        assert status == 0, report
        assert clock.slept == [15] and asked.count(BASE) == 2

    def test_a_page_that_stays_another_build_is_reported_as_one_when_the_wait_is_over(self, monkeypatch, site):
        table = routes_for(site)
        request, _ = settling(table, {BASE: previous(table, BASE)}, times=99)
        status, report, clock = check_settling(monkeypatch, site, request, wait=40)
        assert status == 1, "it answered, so this is a wrong build and not an address that did not answer"
        assert "it is another build" in report
        assert clock.slept == [15, 15, 15]

    def test_a_page_that_was_another_build_and_then_stops_answering_is_still_reported_as_one(self, monkeypatch, site):
        table = routes_for(site)
        answers = iter([previous(table, BASE)])

        def request(url, **kwargs):
            if url != BASE:
                return table.get(url, (404, {}, b""))
            try:
                return next(answers)
            except StopIteration:
                raise OSError("Connection reset by peer") from None

        status, report, _ = check_settling(monkeypatch, site, request, wait=20)
        assert status == 1 and "it is another build" in report

    def test_the_wait_is_one_budget_for_everything_and_what_stays_different_is_named(self, monkeypatch, site):
        table = routes_for(site)
        stale = {BASE + name: previous(table, BASE + name) for name in ("app.js", "styles.css")}
        request, _ = settling(table, stale, times=99)
        status, report, clock = check_settling(monkeypatch, site, request, wait=40)
        assert status == 1
        assert clock.slept == [15, 15, 15], "one wait in all, not one for each file"
        served, exported = stale[BASE + "app.js"][2], (site / "app.js").read_bytes()
        assert f"FAIL  app.js: not what was exported (served {sha(served)[:12]}, exported {sha(exported)[:12]})" in report
        assert "FAIL  styles.css: not what was exported" in report
        assert "2 compute engine files match" in report, "the check goes on to the end"

    def test_a_request_that_fails_outright_is_made_again(self, monkeypatch, site):
        table = routes_for(site)
        request, asked = settling(table, {BASE + "app.js": OSError("Connection reset by peer")})
        status, report, clock = check_settling(monkeypatch, site, request, wait=600)
        assert status == 0, report
        assert clock.slept == [15] and asked.count(BASE + "app.js") == 2


@contextmanager
def serve(routes: dict[str, tuple[int, dict, bytes]]):
    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):  # noqa: N802
            status, headers, body = routes.get(self.path, (404, {}, b"missing"))
            self.send_response(status)
            for key, value in headers.items():
                self.send_header(key, value)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        do_HEAD = do_GET  # noqa: N815

        def log_message(self, *args):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_address[1]}"
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


class TestTheRequestItself:
    def test_it_returns_status_lowercased_headers_and_body(self):
        with serve({"/a": (200, {"Content-Type": "text/plain", "X-Thing": "1"}, b"hello")}) as base:
            status, headers, body = live.request(base + "/a")
        assert status == 200 and body == b"hello"
        assert headers["content-type"] == "text/plain" and headers["x-thing"] == "1"

    def test_an_error_status_is_an_answer_with_its_body_not_an_exception(self):
        with serve({}) as base:
            status, headers, body = live.request(base + "/nothing")
            assert (status, body) == (404, b"missing")

    def test_a_redirect_is_followed_unless_it_is_to_be_looked_at(self):
        with serve({"/old": (301, {"Location": "/new"}, b""), "/new": (200, {}, b"arrived")}) as base:
            assert live.request(base + "/old")[::2] == (200, b"arrived")
            status, headers, body = live.request(base + "/old", follow=False)
            assert status == 301 and headers["location"] == "/new" and body == b""

    def test_a_server_that_is_not_there_raises_for_the_caller_to_retry(self):
        with serve({}) as base:
            pass  # the server is closed now
        with pytest.raises(OSError):
            live.request(base + "/", timeout=3)

    @pytest.mark.skipif(shutil.which("openssl") is None, reason="the certificate is made with the openssl tool")
    def test_a_certificate_nobody_vouches_for_is_refused(self, tmp_path, monkeypatch):
        """This check is the evidence that a site is served over https: it never accepts a certificate it cannot verify."""
        for name in ("HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"):
            monkeypatch.delenv(name, raising=False)
        monkeypatch.setenv("NO_PROXY", "localhost,127.0.0.1")
        cert, key = tmp_path / "cert.pem", tmp_path / "key.pem"
        subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", str(key), "-out", str(cert),
                        "-days", "1", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1"],
                       check=True, capture_output=True)

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):  # noqa: N802
                self.send_response(200)
                self.send_header("Content-Length", "2")
                self.end_headers()
                self.wfile.write(b"ok")

            def log_message(self, *args):
                pass

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.load_cert_chain(cert, key)
        server.socket = context.wrap_socket(server.socket, server_side=True)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            with pytest.raises(OSError) as refused:
                live.request(f"https://localhost:{server.server_address[1]}/", timeout=10)
        finally:
            server.shutdown()
            server.server_close()
            thread.join(timeout=5)
        assert "CERTIFICATE_VERIFY_FAILED" in str(refused.value)

    def test_it_identifies_itself_and_asks_for_no_compression(self):
        seen = {}

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):  # noqa: N802
                seen.update(self.headers)
                self.send_response(200)
                self.send_header("Content-Length", "0")
                self.end_headers()

            def log_message(self, *args):
                pass

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            live.request(f"http://127.0.0.1:{server.server_address[1]}/")
        finally:
            server.shutdown()
            server.server_close()
            thread.join(timeout=5)
        assert seen["User-Agent"] == live.USER_AGENT
        assert seen["Accept-Encoding"] == "identity", "bytes are compared as the host stores them, not as an edge compresses them"

    def test_the_whole_check_runs_over_a_real_socket(self, site):
        routes = {"/" + url[len(BASE):]: row for url, row in routes_for(site, BASE, https=False).items()}
        with serve(routes) as base:
            status, lines = live.check(base + "/", site)
        assert status == 0, "\n".join(lines)


class TestTheCommandLine:
    def test_it_prints_the_report_and_returns_the_status(self, monkeypatch, site, capsys):
        monkeypatch.setattr(live, "request", fake(routes_for(site)))
        assert live.main([BASE, "--site", str(site), "--https", "--cloudflare"]) == 0
        out = capsys.readouterr().out
        assert out.startswith(f"{BASE} against {site}") and out.rstrip().endswith("passed: the address serves what was exported")

    @pytest.mark.parametrize("status,words", [(1, "FAILED: something served"), (2, "challenged this script"), (3, "FAILED: the address did not answer")])
    def test_each_status_has_its_own_verdict(self, monkeypatch, site, capsys, status, words):
        monkeypatch.setattr(live, "check", lambda *args, **kwargs: (status, ["  line"]))
        assert live.main([BASE, "--site", str(site)]) == status
        assert words in capsys.readouterr().out

    def test_an_address_that_is_not_http_is_refused(self, capsys):
        with pytest.raises(SystemExit) as stop:
            live.main(["ftp://enzyme.example/"])
        assert stop.value.code == 2
        assert "must start with http:// or https://" in capsys.readouterr().err

    def test_a_relative_site_is_read_from_the_repository(self, monkeypatch, capsys):
        seen = {}
        monkeypatch.setattr(live, "check", lambda base, site, **kw: seen.update(site=site, **kw) or (0, []))
        live.main([BASE, "--site", "dist/enzyme-impf", "--wait", "30", "--https", "--cloudflare"])
        assert seen["site"] == ROOT / "dist" / "enzyme-impf"
        assert (seen["wait"], seen["https"], seen["cloudflare"]) == (30, True, True)
