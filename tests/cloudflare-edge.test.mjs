import test from "node:test";
import assert from "node:assert/strict";
import {
  isSpaNavigationPath,
  proxyServiceRequest,
  rewriteSpaHtmlForUnkernel,
  serveRangeAsset,
} from "../src/cloudflare-edge.mjs";

test("serveRangeAsset serves HEAD, 206 Partial Content, 416 Out of Range, and full 200 with COOP/COEP", async () => {
  const data = new Uint8Array(100);
  for (let i = 0; i < 100; i++) data[i] = i;
  const mockAssets = {
    async fetch() {
      return new Response(data, { status: 200, headers: { etag: '"v1"' } });
    },
  };

  const headRes = await serveRangeAsset({
    request: new Request("https://app.example.com/unkernel/distro/alpine.erofs", { method: "HEAD" }),
    assets: mockAssets,
    assetPath: "/unkernel/alpine.erofs",
  });
  assert.equal(headRes.status, 200);
  assert.equal(headRes.headers.get("accept-ranges"), "bytes");
  assert.equal(headRes.headers.get("content-length"), "100");
  assert.equal(headRes.headers.get("cross-origin-opener-policy"), "same-origin");

  const r206 = await serveRangeAsset({
    request: new Request("https://app.example.com/unkernel/distro/alpine.erofs", {
      headers: { range: "bytes=10-19" },
    }),
    assets: mockAssets,
    assetPath: "/unkernel/alpine.erofs",
  });
  assert.equal(r206.status, 206);
  assert.equal(r206.headers.get("content-range"), "bytes 10-19/100");
  const slice = new Uint8Array(await r206.arrayBuffer());
  assert.equal(slice.byteLength, 10);
  assert.equal(slice[0], 10);
  assert.equal(slice[9], 19);

  const r416 = await serveRangeAsset({
    request: new Request("https://app.example.com/unkernel/distro/alpine.erofs", {
      headers: { range: "bytes=200-300" },
    }),
    assets: mockAssets,
    assetPath: "/unkernel/alpine.erofs",
  });
  assert.equal(r416.status, 416);
});

test("proxyServiceRequest uses Service Binding, sets content-length, and preserves 204 null body", async () => {
  const calls = [];
  const binding = {
    async fetch(url, init) {
      calls.push({ url, method: init.method, headers: Object.fromEntries(init.headers.entries()) });
      if (url.endsWith("/settle")) return new Response(null, { status: 204 });
      return Response.json({ ok: true }, { status: 200 });
    },
  };

  const res204 = await proxyServiceRequest({
    request: new Request("https://app.example.com/unkernel/services/v1/billing/settle", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-ray": "should-strip",
      },
      body: JSON.stringify({ id: "1" }),
    }),
    targetUrl: "https://api.example.com/v1/billing/settle",
    serviceBinding: binding,
  });
  assert.equal(res204.status, 204);
  assert.equal(res204.headers.get("cross-origin-embedder-policy"), "credentialless");
  assert.equal(calls[0].headers["cf-ray"], undefined);
  assert.equal(calls[0].headers["content-length"], "10");
});

test("isSpaNavigationPath and rewriteSpaHtmlForUnkernel handle /onboarding?step=task and /apps", () => {
  assert.equal(isSpaNavigationPath("/"), true);
  assert.equal(isSpaNavigationPath("/onboarding"), true);
  assert.equal(isSpaNavigationPath("/apps"), true);
  assert.equal(isSpaNavigationPath("/assets/main-abc.js"), false);
  assert.equal(isSpaNavigationPath("/api/health"), false);
  assert.equal(isSpaNavigationPath("/unkernel/boot.mjs"), false);
  assert.equal(isSpaNavigationPath("/onboarding", "POST"), false);

  const sample = `<head>
    <meta http-equiv="Content-Security-Policy" content="require-trusted-types-for 'script'; trusted-types openbot" />
    <script>const FAILED_AFTER_MS = 10000;</script>
    <script type="module" crossorigin src="/assets/main-DEdxMptp.js"></script>
  </head>`;
  const rewritten = rewriteSpaHtmlForUnkernel(sample, {
    brandId: "alpha",
    brandName: "Unbrowse",
    bootScriptUrl: "/unkernel/boot.mjs?v=15",
  });
  assert.doesNotMatch(rewritten, /trusted-types/);
  assert.match(rewritten, /const FAILED_AFTER_MS = 120000;/);
  assert.match(rewritten, /<meta name="unkernel-entry" content="\/assets\/main-DEdxMptp\.js">/);
  assert.match(rewritten, /<script type="module" src="\/unkernel\/boot\.mjs\?v=15"><\/script>/);
});
