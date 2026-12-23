#!/usr/bin/env bash
# Deploys the site's Worker (eagent-site, https://enzyme.impf.ai) and checks what it serves.  Run by
# .github/workflows/enzyme.yml from the repository's root, once the site is exported into dist/enzyme-impf
# (python scripts/export_site.py --out dist/enzyme-impf).  By hand: export the site as above, set the two variables below in
# your shell (never in a file that is committed), and run bash cloud/site/deploy.sh.
#
# Environment: CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID (the account that has impf.ai; the TaoChronos repository uses the
# same two); SITE_URL (optional, https://enzyme.impf.ai: the name of the route in wrangler.toml).  The wrangler it runs is the
# one package-lock.json names.
set -euo pipefail
cd "$(dirname "$0")"
root=$(cd ../.. && pwd)
site="$root/dist/enzyme-impf"
SITE_URL="${SITE_URL:-https://enzyme.impf.ai}"
host="${SITE_URL#https://}"
host="${host%%/*}"

if [ ! -f "$site/index.html" ]; then
  echo "::error::$site is not an exported site: run python scripts/export_site.py --out dist/enzyme-impf first"; exit 1
fi
# the route Cloudflare is given and the address checked below are one name
route=$(sed -n 's/^pattern = "\(.*\)"$/\1/p' wrangler.toml | head -n 1)
if [ "$route" != "$host" ]; then
  echo "::error::SITE_URL names $host, and the route in wrangler.toml is $route"; exit 1
fi

# wrangler and every package under it exactly as package-lock.json has them (versions and integrity hashes), with no
# install script run; the workflow has installed it already, and `npx --no` below runs that copy and never fetches another
[ -x node_modules/.bin/wrangler ] || npm ci --ignore-scripts --no-audit --no-fund

# the headers of the files Cloudflare serves without the Worker: the content types the export wrote, then this directory's
# (added once: a second run finds its block there)
if ! grep -q '^/\*$' "$site/_headers" 2>/dev/null; then
  { if [ -f "$site/_headers" ]; then cat "$site/_headers"; echo; fi; cat _headers; } > "$site/_headers.tmp"
  mv "$site/_headers.tmp" "$site/_headers"
fi

# ---------------------------------------------------------------- deploy
work=$(mktemp -d)
set +e
npx --no -- wrangler deploy 2>&1 | tee "$work/deploy.log"
status=${PIPESTATUS[0]}
set -e
if [ "$status" != 0 ]; then
  if grep -q "externally managed DNS records" "$work/deploy.log"; then
    echo "::error::$host already has a DNS record of its own (a CNAME that pointed it at GitHub Pages, say), and Cloudflare cannot put a Worker's custom domain on it. In Cloudflare open ${host#*.}, DNS, Records, delete the record named ${host%%.*}, then run this workflow again (Actions, enzyme, Run workflow). The Worker is uploaded; only the name is missing."
  elif grep -qiE "authentication error|invalid api token|\[code: 10000\]" "$work/deploy.log"; then
    echo "::error::Cloudflare refused the token. The repository secrets CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID must be those of the account that has ${host#*.}, and the token needs Account, Workers Scripts, Edit and, on the ${host#*.} zone, Workers Routes, Edit (the Edit Cloudflare Workers template)."
  fi
  exit "$status"
fi

# ---------------------------------------------------------------- check what it serves, over HTTPS
# the first time, the DNS record and the certificate take a few minutes (until then the name does not answer), and for
# a short while after any deployment an edge can still serve the previous version: --wait covers both
status=0
python3 "$root/scripts/check_live_site.py" "$SITE_URL/" --site "$site" --https --cloudflare --wait 600 || status=$?
case "$status" in
  0) echo "$SITE_URL: HTTPS from Cloudflare, http redirected, the page, the scripts and the compute engine are what was exported" ;;
  2) echo "::warning::the Worker is deployed, but Cloudflare answered this check with a bot challenge and the files could not be compared: open $SITE_URL in a browser (the lines above say what was and was not seen)" ;;
  3) echo "::error::$SITE_URL did not answer as the page within ten minutes of the deployment: see the DNS record and the certificate of $host in Cloudflare (docs/DEPLOY_ENZYME_IMPF.md)"; exit 1 ;;
  *) echo "::error::$SITE_URL does not serve what was exported (the lines above)"; exit 1 ;;
esac
