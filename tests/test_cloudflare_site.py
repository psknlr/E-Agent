"""The Cloudflare deploy of enzyme.impf.ai: what it ships, what is pinned, and that its pieces name the same things.

Nothing here talks to Cloudflare. The configuration and the workflow are read as files; ``deploy.sh`` is run for real in a
scratch tree with a fake ``npx``/``npm`` and a stub for the live-site check, so that every branch of it is exercised.
"""

from __future__ import annotations

import importlib.util
import json
import os
import re
import shutil
import stat
import subprocess
from pathlib import Path

import pytest
import yaml

ROOT = Path(__file__).resolve().parents[1]
SITE = ROOT / "cloud" / "site"
WORKFLOW = ROOT / ".github" / "workflows" / "enzyme.yml"
HOST = "enzyme.impf.ai"

_spec = importlib.util.spec_from_file_location("export_site", ROOT / "scripts" / "export_site.py")
export_site = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(export_site)


def read_toml(text: str) -> dict:
    """The subset ``wrangler.toml`` uses: tables, arrays of tables, and string, boolean and string-array values.

    Python 3.10, the floor of requires-python, has no ``tomllib``; with it, a test below checks this reader against the real one.
    """
    data: dict = {}
    table = data
    for raw in text.splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("[["):
            table = {}
            data.setdefault(line.strip("[] "), []).append(table)
        elif line.startswith("["):
            table = data.setdefault(line.strip("[] "), {})
        else:
            key, _, value = line.partition("=")
            table[key.strip()] = json.loads(value.strip())
    return data


def read_headers(text: str) -> dict[str, dict[str, str]]:
    """A Cloudflare ``_headers`` file: a path at the start of a line, then its headers, indented under it."""
    rules: dict[str, dict[str, str]] = {}
    path = ""
    for raw in text.splitlines():
        if not raw.strip() or raw.lstrip().startswith("#"):
            continue
        if raw[0] not in " \t":
            path = raw.strip()
            rules[path] = {}
        else:
            name, _, value = raw.strip().partition(":")
            rules[path][name.strip()] = value.strip()
    return rules


@pytest.fixture(scope="module")
def wrangler() -> dict:
    return read_toml((SITE / "wrangler.toml").read_text(encoding="utf-8"))


@pytest.fixture(scope="module")
def workflow() -> dict:
    return yaml.safe_load(WORKFLOW.read_text(encoding="utf-8"))


def steps(workflow: dict) -> list[dict]:
    return workflow["jobs"]["site"]["steps"]


def step(workflow: dict, name_start: str) -> dict:
    found = [s for s in steps(workflow) if s.get("name", "").startswith(name_start)]
    assert len(found) == 1, f"{len(found)} steps start with {name_start!r}"
    return found[0]


class TestTheWorkersConfiguration:
    def test_it_serves_enzyme_impf_ai_as_a_custom_domain_and_nowhere_else(self, wrangler):
        assert wrangler["name"] == "eagent-site"
        assert wrangler["routes"] == [{"pattern": HOST, "custom_domain": True}]
        assert wrangler["workers_dev"] is False, "no *.workers.dev copy of the site"
        assert wrangler["preview_urls"] is False

    def test_its_assets_are_the_directory_the_exporter_writes(self, wrangler):
        assert (SITE / wrangler["assets"]["directory"]).resolve() == ROOT / "dist" / "enzyme-impf"
        exporter = (ROOT / "scripts" / "export_site.py").read_text(encoding="utf-8")
        assert 'default="dist/enzyme-impf"' in exporter
        live = (ROOT / "scripts" / "check_live_site.py").read_text(encoding="utf-8")
        assert 'default="dist/enzyme-impf"' in live

    def test_only_the_page_runs_the_worker_first_so_the_rest_is_not_metered(self, wrangler):
        assert wrangler["assets"]["run_worker_first"] == ["/", "/index.html"]
        assert wrangler["assets"]["binding"] == "ASSETS"
        assert "env.ASSETS.fetch" in (SITE / "src" / "index.js").read_text(encoding="utf-8")

    def test_the_worker_script_exists_and_the_only_variable_is_hsts(self, wrangler):
        assert (SITE / wrangler["main"]).is_file()
        assert wrangler["vars"] == {"HSTS_MAX_AGE": "86400"}
        assert "observability" not in wrangler, "no request logs are kept for a site that handles people's API keys"

    def test_hsts_is_the_same_on_the_page_and_on_the_files(self, wrangler):
        headers = (SITE / "_headers").read_text(encoding="utf-8")
        assert f"Strict-Transport-Security: max-age={wrangler['vars']['HSTS_MAX_AGE']}" in headers

    def test_the_reader_above_agrees_with_a_real_toml_parser(self):
        tomllib = pytest.importorskip("tomllib", reason="tomllib arrived in 3.11; this reader is the route on the 3.10 floor")
        text = (SITE / "wrangler.toml").read_text(encoding="utf-8")
        assert tomllib.loads(text) == read_toml(text)


class TestTheHeadersFile:
    def test_every_file_gets_the_security_headers_and_only_those(self):
        assert read_headers((SITE / "_headers").read_text(encoding="utf-8")) == {"/*": {
            "Strict-Transport-Security": "max-age=86400",
            "X-Content-Type-Options": "nosniff",
            "X-Frame-Options": "SAMEORIGIN",
            "Referrer-Policy": "strict-origin-when-cross-origin",
        }}

    def test_this_block_adds_to_the_exporters_and_does_not_repeat_it(self):
        """deploy.sh puts this directory's block after the one the exporter writes for the engine: no path is named twice."""
        ours = read_headers((SITE / "_headers").read_text(encoding="utf-8"))
        theirs = read_headers(export_site.HEADERS)
        assert theirs and set(ours).isdisjoint(theirs)
        assert all(set(rule) == {"Content-Type"} for rule in theirs.values()), "the engine's content types, nothing else"
        assert theirs["/engine/pyodide/pyodide.asm.wasm"] == {"Content-Type": "application/wasm"}

    def test_no_content_security_policy_is_sent(self):
        """The page sends a person's key to whichever https model endpoint they name, and the engine's worker needs blob: and
        wasm-unsafe-eval: a policy that fits GitHub Pages' behaviour is a decision, not a default."""
        for path in (SITE / "_headers", SITE / "src" / "index.js"):
            assert "content-security-policy" not in path.read_text(encoding="utf-8").lower(), path.name


class TestWranglerIsPinned:
    def test_the_package_pins_one_exact_version(self):
        package = json.loads((SITE / "package.json").read_text(encoding="utf-8"))
        assert package["private"] is True and package["type"] == "module"
        assert list(package["devDependencies"]) == ["wrangler"]
        assert re.fullmatch(r"\d+\.\d+\.\d+", package["devDependencies"]["wrangler"]), "an exact version, not a range"
        assert "dependencies" not in package

    def test_the_lockfile_is_that_package_and_every_entry_has_an_integrity_hash(self):
        package = json.loads((SITE / "package.json").read_text(encoding="utf-8"))
        lock = json.loads((SITE / "package-lock.json").read_text(encoding="utf-8"))
        assert lock["lockfileVersion"] == 3
        assert lock["name"] == package["name"] == lock["packages"][""]["name"]
        assert lock["packages"][""]["devDependencies"] == package["devDependencies"]
        assert lock["packages"]["node_modules/wrangler"]["version"] == package["devDependencies"]["wrangler"]
        entries = {k: v for k, v in lock["packages"].items() if k}
        assert len(entries) > 50
        for key, entry in entries.items():
            assert str(entry.get("integrity", "")).startswith("sha512-"), key
            assert entry.get("resolved", "").startswith("https://registry.npmjs.org/"), key

    def test_the_install_and_wranglers_local_state_are_not_committed(self):
        ignored = (ROOT / ".gitignore").read_text(encoding="utf-8").split()
        for pattern in ("node_modules/", ".wrangler/", "dist/"):
            assert pattern in ignored, pattern


class TestTheWorkflow:
    def test_it_runs_for_a_push_to_main_or_by_hand_and_never_for_a_pull_request(self, workflow):
        triggers = workflow.get("on", workflow.get(True))
        assert set(triggers) == {"push", "workflow_dispatch"}
        assert triggers["push"] == {"branches": ["main"]}

    def test_it_can_read_the_repository_and_nothing_else(self, workflow):
        assert workflow["permissions"] == {"contents": "read"}
        assert "permissions" not in workflow["jobs"]["site"]

    def test_a_deployment_is_never_cancelled_half_way(self, workflow):
        assert workflow["concurrency"] == {"group": "enzyme", "cancel-in-progress": False}

    def test_every_action_is_pinned_to_a_commit_and_checkout_keeps_no_credentials(self, workflow):
        used = [s["uses"] for s in steps(workflow) if "uses" in s]
        assert len(used) == 3
        for action in used:
            assert re.fullmatch(r"actions/[a-z-]+@[0-9a-f]{40}", action), action
        checkout = next(s for s in steps(workflow) if s["uses"].startswith("actions/checkout"))
        assert checkout["with"] == {"persist-credentials": False}

    def test_the_secrets_are_read_by_two_steps_only_and_only_into_their_environment(self, workflow):
        holders = []
        for s in steps(workflow):
            if "${{ secrets." in json.dumps(s):
                holders.append(s["name"])
                assert "secrets." not in s.get("run", ""), f"{s['name']}: a secret is never written into a script"
                assert all(re.fullmatch(r"\$\{\{ secrets\.CLOUDFLARE_[A-Z_]+ \}\}", v) for v in s["env"].values()), s["name"]
        assert holders == ["Are the secrets set?", "Deploy the Worker (enzyme.impf.ai) and check what it serves"]
        assert "env" not in workflow["jobs"]["site"], "no secret at the job level, where every step would see it"
        assert "secrets." not in json.dumps(workflow["env"])
        assert WORKFLOW.read_text(encoding="utf-8").count("${{ secrets.") == 4, "two secrets, each read by two steps"
        deploy = step(workflow, "Deploy the Worker")
        assert deploy["env"] == {"CLOUDFLARE_API_TOKEN": "${{ secrets.CLOUDFLARE_API_TOKEN }}",
                                 "CLOUDFLARE_ACCOUNT_ID": "${{ secrets.CLOUDFLARE_ACCOUNT_ID }}"}
        gate = step(workflow, "Are the secrets set?")
        assert gate["env"] == {"CF_TOKEN": "${{ secrets.CLOUDFLARE_API_TOKEN }}",
                               "CF_ACCOUNT": "${{ secrets.CLOUDFLARE_ACCOUNT_ID }}"}

    def test_without_the_secrets_the_run_builds_and_warns_and_deploys_nothing(self, workflow):
        gate = step(workflow, "Are the secrets set?")
        assert gate["id"] == "secrets"
        assert "::warning::" in gate["run"] and 'echo "ready=0"' in gate["run"] and 'echo "ready=1"' in gate["run"]
        assert "exit" not in gate["run"], "a missing secret is a warning, never a red run"
        for name in ("Install wrangler", "Deploy the Worker"):
            assert step(workflow, name)["if"] == "github.ref == 'refs/heads/main' && steps.secrets.outputs.ready == '1'", name

    def test_only_the_main_branch_is_deployed_and_another_branch_is_told_so(self, workflow):
        """Run workflow on a feature branch would otherwise put unreviewed code on the live site."""
        notice = step(workflow, "Say that only main is deployed")
        assert notice["if"] == "github.ref != 'refs/heads/main'"
        assert "::notice::" in notice["run"] and "deploys nothing" in notice["run"]
        assert "secrets." not in json.dumps(notice)

    def test_wrangler_is_installed_from_the_lockfile_with_no_script_and_no_secret(self, workflow):
        install = step(workflow, "Install wrangler")
        assert install["working-directory"] == "cloud/site"
        assert install["run"] == "npm ci --ignore-scripts --no-audit --no-fund"
        assert "env" not in install

    def test_the_steps_come_in_the_order_that_keeps_a_broken_site_from_being_deployed(self, workflow):
        names = [s.get("name", s.get("uses", "")) for s in steps(workflow)]
        order = [next(i for i, n in enumerate(names) if n.startswith(start)) for start in (
            "Install agent and test dependencies", "Check the actual chat runtime", "Check browser evidence",
            "Check the page's scripts", "Build the compute engine", "Check the WebAssembly engine", "Export the site",
            "Are the secrets set?", "Install wrangler", "Deploy the Worker")]
        assert order == sorted(order)

    def test_the_package_is_installed_the_way_the_pages_deploy_installs_it(self, workflow):
        """The browser and engine tests run the project's own Python for what the page must agree with, and a runner starts
        with none of it installed (the first run of this workflow stopped for that: no module named pydantic)."""
        pages = yaml.safe_load((ROOT / ".github" / "workflows" / "pages.yml").read_text(encoding="utf-8"))
        theirs = [s["run"] for s in pages["jobs"]["build"]["steps"] if "pip install" in s.get("run", "")]
        assert theirs == ["python -m pip install -e '.[dev]'"], "pages.yml installs differently now: follow it"
        assert step(workflow, "Install agent and test dependencies")["run"] == theirs[0]

    def test_it_runs_every_check_the_pages_deploy_runs_before_it_publishes(self, workflow):
        """The Cloudflare site is the Pages site's twin: it is not deployed after fewer checks."""
        pages = yaml.safe_load((ROOT / ".github" / "workflows" / "pages.yml").read_text(encoding="utf-8"))
        theirs = "\n".join(s["run"] for s in pages["jobs"]["build"]["steps"] if "run" in s)
        ours = "\n".join(s["run"] for s in steps(workflow) if "run" in s)
        test_files = sorted(set(re.findall(r"tests/[a-z_]+\.py", theirs)))
        assert len(test_files) >= 10, "pages.yml no longer lists its Python tests this way: update this test"
        for name in test_files:
            assert name in ours, f"pages.yml tests {name} before it deploys, and this workflow does not"
        for needle in ("scripts/build_browser_bundle.py --check", "node --check", "tests/browser-*.test.cjs",
                       "scripts/build_engine.py --check", "tests/engine-*.test.cjs"):
            assert needle in theirs, f"pages.yml no longer runs {needle}: update this test"
            assert needle in ours, f"pages.yml runs {needle} before it deploys, and this workflow does not"
        assert "tests/test_cloudflare_site.py" in ours and "tests/test_check_live_site.py" in ours

    def test_the_engine_is_required_by_its_tests_and_the_export_has_no_custom_domain_file(self, workflow):
        assert step(workflow, "Check the WebAssembly engine")["env"] == {"EAGENT_REQUIRE_ENGINE": "1"}
        assert step(workflow, "Check the WebAssembly engine")["run"] == "node --test tests/engine-*.test.cjs"
        export = step(workflow, "Export the site")["run"]
        assert export == "python scripts/export_site.py --out dist/enzyme-impf", "no CNAME file: Cloudflare makes the name itself"
        assert step(workflow, "Deploy the Worker")["run"] == "bash cloud/site/deploy.sh"

    def test_this_workflows_own_node_tests_exist(self, workflow):
        run = step(workflow, "Check the page's scripts")["run"]
        assert "node --test tests/browser-*.test.cjs tests/cloud-*.test.cjs" in run
        assert list((ROOT / "tests").glob("cloud-*.test.cjs"))

    def test_the_job_may_wait_for_the_first_certificate(self, workflow):
        assert workflow["jobs"]["site"]["timeout-minutes"] >= 20, "the check waits up to ten minutes for a new name"
        assert workflow["env"] == {"WRANGLER_SEND_METRICS": "false"}


# ---------------------------------------------------------------------------------------------------------------------
# deploy.sh, run for real in a scratch tree

FAKE_NPX = """#!/usr/bin/env bash
echo "npx $*" >> "$FAKE_LOG"
cat "$FAKE_SITE/_headers" > "$FAKE_LOG.headers-at-deploy" 2>/dev/null || true
case "${FAKE_WRANGLER:-ok}" in
  ok) echo "Uploaded eagent-site"; echo "Deployed eagent-site triggers: enzyme.impf.ai (custom domain)"; exit 0 ;;
  dns) echo "✘ [ERROR] Cannot add Custom Domain enzyme.impf.ai: externally managed DNS records exist"; exit 1 ;;
  auth) echo "✘ [ERROR] Authentication error [code: 10000]"; exit 1 ;;
  *) echo "something else went wrong"; exit 7 ;;
esac
"""
FAKE_NPM = """#!/usr/bin/env bash
echo "npm $*" >> "$FAKE_LOG"
"""
FAKE_CHECK = """import os, sys
open(os.environ["FAKE_LOG"] + ".check", "w").write(" ".join(sys.argv[1:]))
print("  (the live-site check)")
raise SystemExit(int(os.environ.get("FAKE_CHECK", "0")))
"""
EXPORT_HEADERS = "/engine/pyodide/pyodide.asm.wasm\n  Content-Type: application/wasm\n"


@pytest.fixture
def tree(tmp_path):
    """A scratch copy of what deploy.sh runs from: cloud/site's files, a stub checker, an export, fake tools."""
    root = tmp_path / "repo"
    shutil.copytree(SITE, root / "cloud" / "site", ignore=shutil.ignore_patterns("node_modules", ".wrangler", "package-lock.json"))
    (root / "scripts").mkdir()
    (root / "scripts" / "check_live_site.py").write_text(FAKE_CHECK)
    export = root / "dist" / "enzyme-impf"
    export.mkdir(parents=True)
    (export / "index.html").write_text("<!doctype html><title>x</title>")
    (export / "_headers").write_text(EXPORT_HEADERS)
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    for name, text in (("npx", FAKE_NPX), ("npm", FAKE_NPM)):
        (bin_dir / name).write_text(text)
        (bin_dir / name).chmod(0o755)
    (root / "cloud" / "site" / "node_modules" / ".bin").mkdir(parents=True)
    wrangler = root / "cloud" / "site" / "node_modules" / ".bin" / "wrangler"
    wrangler.write_text("#!/bin/sh\n")
    wrangler.chmod(wrangler.stat().st_mode | stat.S_IXUSR)
    return root, bin_dir, tmp_path / "calls.log"


def deploy(tree, **env):
    root, bin_dir, log = tree
    inherited = {name: value for name, value in os.environ.items() if name != "SITE_URL"}
    merged = {**inherited, "PATH": f"{bin_dir}{os.pathsep}{os.environ['PATH']}", "FAKE_LOG": str(log),
              "FAKE_SITE": str(root / "dist" / "enzyme-impf"), **env}
    return subprocess.run(["bash", str(root / "cloud" / "site" / "deploy.sh")], env=merged, capture_output=True, text=True, timeout=60)


needs_bash = pytest.mark.skipif(shutil.which("bash") is None, reason="deploy.sh is a bash script")


@needs_bash
class TestTheDeployScript:
    def test_the_real_script_parses(self):
        assert subprocess.run(["bash", "-n", str(SITE / "deploy.sh")], capture_output=True).returncode == 0

    def test_it_deploys_checks_and_reports_when_everything_is_right(self, tree):
        done = deploy(tree)
        assert done.returncode == 0, done.stdout + done.stderr
        assert "enzyme.impf.ai: HTTPS from Cloudflare, http redirected" in done.stdout
        root, _, log = tree
        assert "npx --no -- wrangler deploy" in log.read_text()
        assert (log.parent / "calls.log.check").read_text() == \
            f"https://enzyme.impf.ai/ --site {root}/dist/enzyme-impf --https --cloudflare --wait 600"

    def test_wrangler_is_not_installed_again_when_the_workflow_already_did(self, tree):
        deploy(tree)
        assert "npm" not in tree[2].read_text()

    def test_without_an_installed_wrangler_it_installs_the_locked_one_and_runs_no_script(self, tree):
        root, _, log = tree
        shutil.rmtree(root / "cloud" / "site" / "node_modules")
        assert deploy(tree).returncode == 0
        assert "npm ci --ignore-scripts --no-audit --no-fund" in log.read_text()

    def test_the_files_headers_are_the_exports_then_ours_and_are_in_place_when_wrangler_runs(self, tree):
        root, _, log = tree
        deploy(tree)
        merged = (root / "dist" / "enzyme-impf" / "_headers").read_text()
        ours = (SITE / "_headers").read_text()
        assert merged == EXPORT_HEADERS + "\n" + ours
        assert (log.parent / "calls.log.headers-at-deploy").read_text() == merged

    def test_a_second_run_does_not_add_the_block_again(self, tree):
        root, _, _ = tree
        deploy(tree)
        once = (root / "dist" / "enzyme-impf" / "_headers").read_text()
        deploy(tree)
        assert (root / "dist" / "enzyme-impf" / "_headers").read_text() == once
        assert once.count("Strict-Transport-Security") == 1

    def test_an_export_without_the_engine_has_no_headers_file_and_gets_ours(self, tree):
        root, _, _ = tree
        (root / "dist" / "enzyme-impf" / "_headers").unlink()
        assert deploy(tree).returncode == 0
        assert (root / "dist" / "enzyme-impf" / "_headers").read_text() == (SITE / "_headers").read_text()

    def test_a_name_other_than_the_routes_is_refused_before_anything_is_uploaded(self, tree):
        done = deploy(tree, SITE_URL="https://elsewhere.impf.ai")
        assert done.returncode == 1
        assert "::error::SITE_URL names elsewhere.impf.ai, and the route in wrangler.toml is enzyme.impf.ai" in done.stdout
        assert not tree[2].exists(), "nothing ran"

    def test_a_site_that_was_not_exported_is_refused(self, tree):
        shutil.rmtree(tree[0] / "dist")
        done = deploy(tree)
        assert done.returncode == 1 and "is not an exported site" in done.stdout and "export_site.py" in done.stdout

    def test_a_name_that_already_has_a_dns_record_is_explained_with_what_to_delete(self, tree):
        done = deploy(tree, FAKE_WRANGLER="dns")
        assert done.returncode == 1
        assert "::error::enzyme.impf.ai already has a DNS record of its own" in done.stdout
        assert "open impf.ai, DNS, Records, delete the record named enzyme" in done.stdout
        assert "Run workflow" in done.stdout
        assert not (tree[2].parent / "calls.log.check").exists(), "nothing is checked when the deployment failed"

    def test_a_refused_token_is_explained_with_the_permissions_it_needs(self, tree):
        done = deploy(tree, FAKE_WRANGLER="auth")
        assert done.returncode == 1
        assert "Cloudflare refused the token" in done.stdout
        assert "Workers Scripts, Edit" in done.stdout and "Workers Routes, Edit" in done.stdout
        assert "CLOUDFLARE_ACCOUNT_ID" in done.stdout

    def test_any_other_wrangler_failure_keeps_its_exit_status_and_adds_no_guess(self, tree):
        done = deploy(tree, FAKE_WRANGLER="other")
        assert done.returncode == 7
        assert "::error::" not in done.stdout

    @pytest.mark.parametrize("check,code,marker", [
        (0, 0, "HTTPS from Cloudflare"),
        (2, 0, "::warning::the Worker is deployed, but Cloudflare answered this check with a bot challenge"),
        (3, 1, "::error::https://enzyme.impf.ai did not answer as the page within ten minutes"),
        (1, 1, "::error::https://enzyme.impf.ai does not serve what was exported"),
    ])
    def test_each_outcome_of_the_check_is_a_pass_a_warning_or_a_failure(self, tree, check, code, marker):
        done = deploy(tree, FAKE_CHECK=str(check))
        assert done.returncode == code, done.stdout
        assert marker in done.stdout
        if code:
            assert "HTTPS from Cloudflare" not in done.stdout

    def test_the_name_checked_is_the_name_given(self, tree):
        (tree[0] / "cloud" / "site" / "wrangler.toml").write_text(
            (SITE / "wrangler.toml").read_text().replace(HOST, "other.impf.ai"))
        done = deploy(tree, SITE_URL="https://other.impf.ai")
        assert done.returncode == 0, done.stdout
        assert (tree[2].parent / "calls.log.check").read_text().startswith("https://other.impf.ai/ ")


class TestTheDocumentation:
    def test_the_guide_names_the_secrets_the_workflow_and_the_name(self):
        text = (ROOT / "docs" / "DEPLOY_ENZYME_IMPF.md").read_text(encoding="utf-8")
        for needle in ("CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID", HOST, "enzyme.yml", "cloud/site", "check_live_site.py"):
            assert needle in text, needle

    def test_the_readme_points_at_the_cloudflare_route(self):
        row = next(l for l in (ROOT / "README.md").read_text(encoding="utf-8").splitlines() if "DEPLOY_ENZYME_IMPF.md" in l)
        assert "Cloudflare" in row
