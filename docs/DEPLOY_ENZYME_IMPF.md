# Serve E-Agent at `enzyme.impf.ai`

The application is a static site: HTML, CSS, JavaScript, a pre-built evidence
bundle and, for the compute agents, a pinned build of Python as WebAssembly
(about 20 MB, see [`ENGINE.md`](ENGINE.md)). No Python process runs on the server.
**Browser + API mode needs no backend at all.**

There are three ways to make `enzyme.impf.ai` work. Pick one.

| | What `enzyme.impf.ai` does | What you host | Address bar |
| --- | --- | --- | --- |
| **1. Cloudflare Worker** (recommended; the way `chat.impf.ai` is served) | serves the application itself, over HTTPS, from Cloudflare | nothing: this repository's workflow builds and deploys it | stays `enzyme.impf.ai` |
| **2. Redirect** | sends every visitor to the GitHub Pages site, which already carries the whole application | a few bytes of redirect config | changes to `psknlr.github.io/E-Agent/` |
| **3. Your own copy** | serves the application itself | the exported site (about 20 MB with the engine) | stays `enzyme.impf.ai` |

Parts that are outside this repository and need someone who owns the `impf.ai`
domain are flagged **[you]** below. For Option 1 there are three, and none is a
command: two repository secrets, and a DNS record that must not exist.

---

## Option 1 — a Cloudflare Worker, deployed by this repository

`cloud/site` is a small Cloudflare Worker whose static assets are the exported
site, and [`.github/workflows/enzyme.yml`](../.github/workflows/enzyme.yml)
deploys it. It is the method the TaoChronos repository uses for `chat.impf.ai`
(a Worker with static assets, a custom-domain route, GitHub Actions and two
secrets). Cloudflare itself creates the DNS record and issues the TLS certificate
for the custom domain, the address bar stays `enzyme.impf.ai`, and the GitHub
Pages site (`https://psknlr.github.io/E-Agent/`, built by `pages.yml`) goes on
being built from the same commit, unchanged.

### What a run does

On every push to `main`, and when started by hand (**Actions → enzyme → Run
workflow**), the workflow:

1. installs the project and runs the checks the GitHub Pages deploy runs before it
   publishes (the Python tests of the chat runtime and the export, that the
   evidence bundle matches the code, the page's scripts, the browser tests), plus
   the Worker's tests and the tests of this deployment itself;
2. builds the compute engine and runs the engine tests against it;
3. exports the site with `scripts/export_site.py --out dist/enzyme-impf`, which
   checks every file and the engine against its manifest;
4. **if the two secrets below are set and the branch is `main`**: installs wrangler from
   `cloud/site/package-lock.json` (exact versions, install scripts off, and no
   secret in that step), deploys the Worker, then asks `https://enzyme.impf.ai` for
   what was exported with `scripts/check_live_site.py`. For a short while after a
   deployment an edge can still answer with the previous version, so the check keeps
   asking for up to ten minutes before it calls a difference a failure.

It never runs for a pull request, because it holds the Cloudflare credentials, and
every action in it is pinned to a commit. Started by hand on another branch, it
builds and checks that branch and deploys nothing, so that nothing reaches the live
site without being merged first.

The check in step 4 compares the **page** by its title and its `?v=` cache-busters
(Cloudflare can add a script to a page, so its bytes are not compared), **every
script and data file byte for byte**, **every engine file against the SHA-256 in
the engine manifest**, the WebAssembly as `application/wasm` (a browser requires
it), the `Strict-Transport-Security` header, and that `http://enzyme.impf.ai` is
sent on to `https://` with a 301. A new name takes a few minutes to get its record
and certificate, so it keeps asking for up to ten minutes. The run is red if
something served is not what was exported.

### What the Worker does

- **`/` and `/index.html`** pass through the Worker, which sends plain `http://` on
  to `https://` (301, path and query kept; `localhost` is left alone, so the site
  can be tried locally) and adds `Strict-Transport-Security` (a day, so that a
  mistake in the certificate can be undone quickly; `HSTS_MAX_AGE` in
  `cloud/site/wrangler.toml`, `0` sends none), `X-Content-Type-Options: nosniff`,
  `X-Frame-Options: SAMEORIGIN` and `Referrer-Policy`. Anything but `GET` and `HEAD`
  is refused with a 405.
- **Every other file** (scripts, the evidence bundle, the engine) is served by
  Cloudflare directly, with the same four headers from `cloud/site/_headers`,
  and the engine's content types from the export's own `_headers`. Static asset
  requests are free and unmetered, so the Free plan's 100,000 Worker requests a
  day count page loads only.
- There is no server-side code and no state: the Worker stores nothing,
  `wrangler.toml` turns no request logging (observability) on, and the page sends
  an API key only to the model endpoint the person types in, as before. No `Content-Security-Policy` is sent:
  the page sends the key to whichever HTTPS model endpoint is entered, and the
  engine's worker needs `blob:` and `'wasm-unsafe-eval'`; a policy is a decision
  to take with the owner of the domain, not a default.

### What only you can do — **[you]**

1. **Add two repository secrets** (this repository: **Settings → Secrets and
   variables → Actions → New repository secret**). They are the two the TaoChronos
   repository already has, for the Cloudflare account that serves `impf.ai`:

   | Secret | What it is |
   | --- | --- |
   | `CLOUDFLARE_API_TOKEN` | an API token made from Cloudflare's **Edit Cloudflare Workers** template: Account · Workers Scripts · Edit, and Zone · Workers Routes · Edit on the `impf.ai` zone |
   | `CLOUDFLARE_ACCOUNT_ID` | the ID of that account (the dashboard shows it on its Workers & Pages page) |

   Put them only in that form: never in a chat, an issue, a file of the repository
   or a command that is logged. Without them the workflow still builds, tests and
   exports the site, prints a warning that it is not deployed, and is green.
2. **Make sure the `impf.ai` DNS zone has no record named `enzyme`** (**Cloudflare →
   `impf.ai` → DNS → Records**; a CNAME that pointed it at GitHub Pages, say).
   Cloudflare puts a Worker's custom domain only on a name with no DNS record of the
   account's own, and makes the record itself. If one is there, the deployment says
   so, and says what to delete; delete it and run the workflow again.
3. **Run it**: merge to `main`, or start the workflow by hand.

### If a run says …

| The run says | It means | What to do |
| --- | --- | --- |
| warning: *the site is not deployed to enzyme.impf.ai until the repository secrets … are set* (the run is green) | a secret is missing or empty | add both (step 1) |
| error: *enzyme.impf.ai already has a DNS record of its own* | a record named `enzyme` exists in the zone | delete it (step 2) and run the workflow again; the Worker is already uploaded, only the name is missing |
| error: *Cloudflare refused the token* | the token or the account ID is not the one for the account that has `impf.ai`, or the token cannot edit Workers scripts and routes | make a token from the template (step 1) and replace the secret |
| error: *did not answer as the page within ten minutes* | the new name has no record or certificate yet, or something else answers it (a record that still points at GitHub Pages is answered by GitHub, not Cloudflare) | look at the Worker's **Custom Domains** in Cloudflare, then run the workflow again |
| warning: *answered this check with a bot challenge* | the Worker is deployed; Cloudflare's bot protection answered the check instead of the page, so nothing could be compared | open the site in a browser |
| error: *does not serve what was exported* (the lines above name the file) | a cache or another build answers for that file | purge it in Cloudflare, or run the workflow again |

### Try it, or deploy it, by hand

No Cloudflare account is needed to run the Worker on your machine (wrangler runs
it in a local copy of Cloudflare's runtime):

```bash
python scripts/build_engine.py                      # the compute engine; needs network once, then cached
python scripts/export_site.py --out dist/enzyme-impf
cd cloud/site
npm ci --ignore-scripts --no-audit --no-fund
npx --no -- wrangler dev --local --local-upstream localhost
```

Open the address it prints, press **Start on this device** in the Compute engine
card, and from another shell run the same check the workflow runs:

```bash
python scripts/check_live_site.py http://localhost:8787/
```

Without `--local-upstream localhost`, wrangler shows the Worker the route's own
name over plain http, and the Worker does what it should: it sends you on to
`https://enzyme.impf.ai`.

To deploy by hand, export the site as above, set the two variables in your shell
(not in a file that is committed), and run `bash cloud/site/deploy.sh`. It
deploys, explains the two failures above, and runs the check. To check any address
against an export: `python scripts/check_live_site.py https://enzyme.impf.ai/ --https --cloudflare --wait 600`
(`--site DIR` names the export; add `--site web` when checking the GitHub Pages
site, which serves `web/` itself).

### What changes for a visitor

The page is the same page at a new origin. What it keeps in the browser (saved
templates, the backend URL, the engine's start-automatically choice) is stored per
origin, so someone who used the GitHub Pages address starts at `enzyme.impf.ai`
with none of it; API keys are never saved. A model provider sees the origin
`https://enzyme.impf.ai`, so it must allow browser requests from it (see "Provider
CORS" below).

---

## Option 2 — redirect to the GitHub Pages site

The Pages site (`https://psknlr.github.io/E-Agent/`) is built from `main` by
`.github/workflows/pages.yml`, which also builds and tests the compute engine, so
once a change is on `main` the Pages site carries the whole application. A
domain that only needs to lead there does not need a copy of it.

```bash
python scripts/export_site.py --redirect-to https://psknlr.github.io/E-Agent/ --out dist/enzyme-redirect
# add --cname enzyme.impf.ai if the redirect itself is served from GitHub Pages
```

This writes no application files, only what a host needs to send visitors on:

| File | Use it on |
| --- | --- |
| `index.html`, `404.html` | any host that only serves files (S3, GitHub Pages): a page that redirects at once and says where it went |
| `_redirects` | Netlify and Cloudflare Pages: a real HTTP 301 for every path |
| `vercel.json` | Vercel: the same, as a permanent redirect |
| `.htaccess` | Apache (`mod_rewrite`) |
| `nginx-redirect.conf.example` | nginx: one `return 301` line for the server block |

Use the one your host understands and ignore the rest. A host that can answer
with a real 301 should; the HTML page is the fallback for hosts that cannot.
The target must be a plain HTTPS URL (the exporter refuses anything else), and
because visitors end up on `psknlr.github.io`, your model provider must allow
browser requests from that origin (see "Provider CORS" below).

Then add the DNS record for the host you chose (the DNS section below).

If you would rather keep `enzyme.impf.ai` in the address bar without hosting a
copy, the Pages site itself can take a custom domain (the repository's
**Settings → Pages → Custom domain**, plus a `CNAME` record pointing at
`psknlr.github.io`). That moves where the main site lives, so it is the
repository owner's call and is not done by anything here; Option 1 does not need it.

---

## Option 3 — host your own copy

### 1. Build the portable bundle

From a checkout of this repository:

```bash
python scripts/build_engine.py        # the compute engine; needs network once, then cached

# Browser + API mode (recommended; no backend needed)
python scripts/export_site.py --out dist/enzyme-impf

# …or, if the impf host is GitHub Pages or Cloudflare Pages and wants the
# custom domain written into the build:
python scripts/export_site.py --out dist/enzyme-impf --cname enzyme.impf.ai

# …or, to also pin an optional Python backend URL into the build:
python scripts/export_site.py --out dist/enzyme-impf --backend-url https://eagent-api.impf.ai

# …or without the 20 MB engine (the page then says the engine is not published
# and keeps working with the evidence tools and calculator):
python scripts/export_site.py --out dist/enzyme-impf --without-engine
```

The script copies the verified static files, writes `config.json`, optionally
writes `CNAME`, checks that every asset and JSON file resolves, and **checks the
copied engine against its build manifest** (every file's SHA-256, and that it was
built from this checkout). The result in `dist/enzyme-impf/` is the exact set of
files to publish. It also writes a `_headers` file (read by Netlify and
Cloudflare Pages and Workers; harmless elsewhere).

> Rebuilding the science bundle is a separate step and is only needed if the
> reference data or the agents changed: `python scripts/build_browser_bundle.py`
> (CI runs `--check`).

### 2. Publish to the impf host — pick one

#### A. Static host (nginx, S3 + CloudFront, Apache, any CDN) — **[you]**
Upload the **contents** of `dist/enzyme-impf/` to the site's web root so that
`index.html` is served at `/`. No server-side code runs. Serve `.json` as
`application/json` and `.js` as `text/javascript` (most hosts do by default),
**and the engine's `.wasm` as `application/wasm`**, which browsers require for
the runtime to start; the page's Compute engine card says so if yours does not.
For nginx add `types { application/wasm wasm; }` (inside `http` or `server`); for
Apache `AddType application/wasm .wasm`. The type your host gives `.mjs` files
does not matter. If your host sends a `Content-Security-Policy` header, allow
`blob:` and `'wasm-unsafe-eval'` in `script-src` for the engine worker (see
[`ENGINE.md`](ENGINE.md)); most static hosts send none.

#### B. GitHub Pages on an impf-owned repo — **[you]**
1. Create/choose a repo under the impf org (e.g. `impf/enzyme`), and copy the
   `dist/enzyme-impf/` files into it (the `CNAME` file is present when you
   exported with `--cname enzyme.impf.ai`).
2. Push, then in that repo: **Settings → Pages → Build and deployment → Deploy
   from a branch** (or a Pages Action), selecting the branch/folder that holds
   `index.html`.
3. **Settings → Pages → Custom domain** → enter `enzyme.impf.ai` → **Save**,
   then tick **Enforce HTTPS** once the certificate is issued.

#### C. Cloudflare Pages / Netlify / Vercel — **[you]**
Create a project from the impf repo (or drag-and-drop `dist/enzyme-impf/`).
Build command: none. Output/publish directory: the folder with `index.html`.
Add `enzyme.impf.ai` as a custom domain in the project's domain settings.
Cloudflare Pages and Netlify pick up the `_headers` file for the engine's types;
on Vercel set the same two types in `vercel.json`.

> This GitHub repository (`psknlr/E-Agent`) and its Pages deploy are **not**
> changed by this option; no `CNAME` is added here.

---

## DNS for Options 2 and 3 — **[you]**

(Option 1 needs no record of your own: Cloudflare makes it.)

`enzyme` is a subdomain, so a `CNAME` record is correct (no apex-domain
limitations apply). In the `impf.ai` DNS zone, add **one** record whose target
is given by the host you picked:

| Host | Record | Name | Target |
| --- | --- | --- | --- |
| GitHub Pages | CNAME | `enzyme` | `<impf-org>.github.io` |
| Cloudflare Pages | CNAME | `enzyme` | `<project>.pages.dev` |
| Netlify | CNAME | `enzyme` | `<site>.netlify.app` |
| Vercel | CNAME | `enzyme` | `cname.vercel-dns.com` |
| Your own nginx/CDN | CNAME (or A/AAAA) | `enzyme` | the host's name (or its IP) |

Use the exact target the host shows in its custom-domain screen. TLS
certificates are issued automatically by every host above once the record
resolves; this can take a few minutes to a few hours. Then enforce HTTPS.

---

## If you also run the optional Python backend

Browser + API mode does not need this. Only if you want **Python backend**
mode reachable from `enzyme.impf.ai`:

- Deploy the backend (see [`WEB_CHAT.md`](WEB_CHAT.md) and
  [`../render.yaml`](../render.yaml)) at an HTTPS URL, e.g.
  `https://eagent-api.impf.ai`.
- Allow the new frontend origin on the backend:
  `EAGENT_ALLOWED_ORIGINS=https://enzyme.impf.ai` (comma-separate to add more).
  Add only origins you operate.
- Pin the backend URL into the build with
  `--backend-url https://eagent-api.impf.ai` (Option 3, step 1; for Option 1 it
  is an addition to the export step of `enzyme.yml`), or leave it blank and let
  users enter it under **Agent connection**.

---

## Verify

Open `https://enzyme.impf.ai` (or wherever it leads) and confirm:

1. The status reads **Browser tools loaded** and the **Agents** panel lists the
   evidence tools, the calculator and the compute agents. This needs no key and
   proves the static bundle was served correctly.
2. The **Compute engine** card reads **OFF** with its download size (or **NOT
   PUBLISHED** if you exported with `--without-engine`). Press **Start on this
   device**: it should reach **RUNNING** in a few seconds, with *Integrity: every
   file checked against its SHA-256* and *Self-test: 4 calls match the native
   build*. If it says the WebAssembly binary was refused, serve `.wasm` as
   `application/wasm` as in Option 3, step 2A.
3. Under **Model**, enter your API key, exact model name and full API URL, then
   send “Align MKTAYIAKQRQISFVKSHFSRQ with MKTAYLAKQRQVSFVKSHFSRQ and report the
   identity.” A first successful reply flips the status to **Chat ready** and
   shows the research trace with a `WASM · CPU` result.

For Option 1 the workflow's last step has already compared the live site with the
export (the section above says what it compares); `scripts/check_live_site.py` runs
the same comparison against any address.

**Provider CORS still applies.** Browser + API mode calls your model endpoint
directly from the page, so the endpoint must allow cross-origin requests from the
origin the page is finally served from (`https://enzyme.impf.ai` for Options 1 and
3, `https://psknlr.github.io` for Option 2). Anthropic's browser-access header is
sent automatically; some providers and gateways reject browser origins — if so,
use an endpoint that permits them, or run Python backend mode. This is a
provider transport policy, not an E-Agent setting.

---

## What this guide does not do

- It does not create the Cloudflare secrets or change the `impf.ai` DNS zone, and
  it does not touch an impf host: those are the **[you]** steps above and need
  access this repository does not have.
- It does not move the primary GitHub Pages site; `psknlr.github.io/E-Agent/`
  keeps working unchanged.
