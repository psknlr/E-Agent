// The Worker in front of https://enzyme.impf.ai: the page over https only, with the security headers.  Every other file
// of the site (the scripts, the evidence bundle, the compute engine) Cloudflare serves directly, free and unmetered, with
// the headers in _headers (wrangler.toml: run_worker_first names only the page).  There is no server-side code and no
// state: the site is the exported copy of web/ (scripts/export_site.py).
// Deployed by .github/workflows/enzyme.yml, the way chat.impf.ai is (cloud/site/deploy.sh).

const LOCAL = new Set(["localhost", "127.0.0.1", "[::1]"]);
const DEFAULT_HSTS = 86400;

/** HSTS_MAX_AGE (seconds) from the Worker's variables: a whole number from 0 to a year, else a day. */
export function hstsSeconds(value) {
  const text = String(value ?? "").trim();
  if (!/^\d{1,8}$/.test(text)) return DEFAULT_HSTS;
  const seconds = Number(text);
  return seconds <= 31536000 ? seconds : DEFAULT_HSTS;
}

/** The headers every answer of the Worker carries: https from now on, no sniffing, no framing by other sites. */
export function secured(response, hsts = DEFAULT_HSTS) {
  const headers = new Headers(response.headers);
  if (hsts > 0) headers.set("Strict-Transport-Security", `max-age=${hsts}`);
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("X-Frame-Options", "SAMEORIGIN");
  headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    // the page asks for an API key, so it is never served over http: the address is sent on, unchanged but for its scheme
    if (url.protocol === "http:" && !LOCAL.has(url.hostname)) {
      url.protocol = "https:";
      return new Response(null, { status: 301, headers: { Location: url.href, "Cache-Control": "max-age=3600" } });
    }
    const hsts = hstsSeconds(env.HSTS_MAX_AGE);
    if (request.method !== "GET" && request.method !== "HEAD") {
      return secured(new Response("Method not allowed", { status: 405, headers: { Allow: "GET, HEAD", "Content-Type": "text/plain; charset=utf-8" } }), hsts);
    }
    return secured(await env.ASSETS.fetch(request), hsts);
  },
};
