"use strict";
// The Worker in front of https://enzyme.impf.ai (cloud/site/src/index.js): the page over https only, with the security headers,
// and nothing else of its own. The files are Cloudflare's (the ASSETS binding), so they are faked here.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const worker = () => import(pathToFileURL(path.join(__dirname, "..", "cloud", "site", "src", "index.js")).href);

function bindings(vars = {}, answer) {
  const asked = [];
  return {
    asked,
    ASSETS: {
      async fetch(request) {
        asked.push(request);
        return answer
          ? answer(request)
          : new Response("<!doctype html><title>E-Agent</title>", {
              status: 200, statusText: "OK", headers: { "Content-Type": "text/html; charset=utf-8", ETag: '"abc"' },
            });
      },
    },
    HSTS_MAX_AGE: "86400",
    ...vars,
  };
}

const ask = async (url, init, env = bindings()) => {
  const { default: handler } = await worker();
  return { response: await handler.fetch(new Request(url, init), env), env };
};

test("a page asked for over http is sent on to https, with its path and query, and nothing is fetched", async () => {
  const { response, env } = await ask("http://enzyme.impf.ai/some/page?x=1&y=%20z");
  assert.equal(response.status, 301);
  assert.equal(response.headers.get("Location"), "https://enzyme.impf.ai/some/page?x=1&y=%20z");
  assert.equal(response.headers.get("Cache-Control"), "max-age=3600");
  assert.equal(env.asked.length, 0, "the redirect must not reach the files");
});

test("http on this machine is left alone, so the site can be tried locally", async () => {
  for (const host of ["localhost:8787", "127.0.0.1:8787", "[::1]:8787"]) {
    const { response, env } = await ask(`http://${host}/`);
    assert.equal(response.status, 200, host);
    assert.equal(env.asked.length, 1, host);
  }
});

test("a page over https is the file Cloudflare has, unchanged, with the security headers on it", async () => {
  const { response, env } = await ask("https://enzyme.impf.ai/");
  assert.equal(response.status, 200);
  assert.equal(await response.text(), "<!doctype html><title>E-Agent</title>");
  assert.equal(response.headers.get("Content-Type"), "text/html; charset=utf-8");
  assert.equal(response.headers.get("ETag"), '"abc"', "the file's own headers survive");
  assert.equal(response.headers.get("Strict-Transport-Security"), "max-age=86400");
  assert.equal(response.headers.get("X-Content-Type-Options"), "nosniff");
  assert.equal(response.headers.get("X-Frame-Options"), "SAMEORIGIN");
  assert.equal(response.headers.get("Referrer-Policy"), "strict-origin-when-cross-origin");
  assert.equal(env.asked.length, 1);
  assert.equal(new URL(env.asked[0].url).pathname, "/");
});

test("a redirect or a missing file from the files keeps its status, and carries the headers too", async () => {
  const redirect = await ask("https://enzyme.impf.ai/index.html", undefined,
    bindings({}, () => new Response(null, { status: 308, headers: { Location: "/" } })));
  assert.equal(redirect.response.status, 308);
  assert.equal(redirect.response.headers.get("Location"), "/");
  assert.equal(redirect.response.headers.get("X-Content-Type-Options"), "nosniff");

  const missing = await ask("https://enzyme.impf.ai/nope", undefined,
    bindings({}, () => new Response("Not found", { status: 404, statusText: "Not Found" })));
  assert.equal(missing.response.status, 404);
  assert.equal(missing.response.statusText, "Not Found");
  assert.equal(missing.response.headers.get("Strict-Transport-Security"), "max-age=86400");
});

test("HEAD is answered like GET, with no body", async () => {
  const { response } = await ask("https://enzyme.impf.ai/", { method: "HEAD" },
    bindings({}, () => new Response(null, { status: 200, headers: { "Content-Type": "text/html" } })));
  assert.equal(response.status, 200);
  assert.equal(await response.text(), "");
  assert.equal(response.headers.get("X-Frame-Options"), "SAMEORIGIN");
});

test("anything but GET and HEAD is refused before it reaches the files, and says what is allowed", async () => {
  for (const method of ["POST", "PUT", "DELETE", "PATCH", "OPTIONS"]) {
    const { response, env } = await ask("https://enzyme.impf.ai/", { method, body: method === "DELETE" ? undefined : "x" });
    assert.equal(response.status, 405, method);
    assert.equal(response.headers.get("Allow"), "GET, HEAD", method);
    assert.equal(response.headers.get("X-Content-Type-Options"), "nosniff", method);
    assert.equal(env.asked.length, 0, method);
  }
});

test("a plain-http POST is sent to https first, as the address is what is wrong", async () => {
  const { response } = await ask("http://enzyme.impf.ai/", { method: "POST", body: "x" });
  assert.equal(response.status, 301);
});

test("HSTS_MAX_AGE is the variable's whole number of seconds, a year at most, else a day; 0 sends none", async () => {
  const { hstsSeconds } = await worker();
  assert.equal(hstsSeconds("86400"), 86400);
  assert.equal(hstsSeconds(" 3600 "), 3600);
  assert.equal(hstsSeconds("31536000"), 31536000);
  assert.equal(hstsSeconds("31536001"), 86400, "more than a year is a mistake, not a setting");
  for (const bad of ["", "abc", "-1", "1e9", "12.5", undefined, null, "99999999999"]) assert.equal(hstsSeconds(bad), 86400, String(bad));
  assert.equal(hstsSeconds("0"), 0);

  const { response } = await ask("https://enzyme.impf.ai/", undefined, bindings({ HSTS_MAX_AGE: "0" }));
  assert.equal(response.headers.get("Strict-Transport-Security"), null);
  assert.equal(response.headers.get("X-Content-Type-Options"), "nosniff", "the other headers do not depend on it");

  const week = await ask("https://enzyme.impf.ai/", undefined, bindings({ HSTS_MAX_AGE: "604800" }));
  assert.equal(week.response.headers.get("Strict-Transport-Security"), "max-age=604800");
});

test("the Worker has no state, no cookies and no other route: nothing but the files and those headers", async () => {
  const { response } = await ask("https://enzyme.impf.ai/");
  assert.equal(response.headers.get("Set-Cookie"), null);
  const keys = [...response.headers.keys()].sort();
  assert.deepEqual(keys, ["content-type", "etag", "referrer-policy", "strict-transport-security", "x-content-type-options", "x-frame-options"]);
});
