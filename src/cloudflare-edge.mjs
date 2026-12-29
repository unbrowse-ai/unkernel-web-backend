/**
 * Reusable Cloudflare Workers edge middleware for zero-cost `unkernel` web backends.
 *
 * Handles:
 * 1. HTTP Range (`206 Partial Content` / `416` / `HEAD`) for `*.erofs` distro images
 *    (required by `unkernel`'s `openDistroDisk()`).
 * 2. Cached Alpine APK mirror proxy (`/unkernel/apk/*` -> `https://dl-cdn.alpinelinux.org/*`).
 * 3. Service-Binding proxy (`/unkernel/services/*` etc.) to avoid Cloudflare Error 1042
 *    and safely preserve `204`/`205`/`304` null-body responses.
 * 4. SPA HTML rewriting on ALL non-asset routes (`/`, `/onboarding`, `/apps`, etc.) so
 *    direct loads and hard-refreshes always boot `/unkernel/boot.mjs` with COOP/COEP headers.
 */
import { DEFAULT_ALLOWED_HEADERS, isNullBodyStatus } from "./rpc-tunnel.mjs";

export function withUnkernelIsolationHeaders(response, extraHeaders = {}) {
  const headers = new Headers(response.headers);
  headers.set("cross-origin-opener-policy", "same-origin");
  headers.set("cross-origin-embedder-policy", "credentialless");
  headers.set("referrer-policy", "strict-origin-when-cross-origin");
  for (const [k, v] of Object.entries(extraHeaders)) {
    if (v !== undefined) headers.set(k, String(v));
  }
  const nullBody = isNullBodyStatus(response.status);
  return new Response(nullBody ? null : response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export async function serveRangeAsset({ request, assets, assetPath, extraHeaders = {} }) {
  const url = new URL(request.url);
  const assetRes = await assets.fetch(new Request(new URL(assetPath, url.origin)));
  if (!assetRes.ok) {
    return withUnkernelIsolationHeaders(assetRes, extraHeaders);
  }
  const bytes = new Uint8Array(await assetRes.arrayBuffer());
  const total = bytes.byteLength;
  const etag = assetRes.headers.get("etag") || `"erofs-${total}"`;
  const baseHeaders = {
    "content-type": "application/octet-stream",
    "accept-ranges": "bytes",
    etag,
    "cache-control": "public, max-age=86400",
  };

  if (request.method === "HEAD") {
    return withUnkernelIsolationHeaders(
      new Response(null, {
        status: 200,
        headers: { ...baseHeaders, "content-length": String(total) },
      }),
      extraHeaders,
    );
  }

  const rangeHeader = request.headers.get("range");
  if (rangeHeader) {
    const m = rangeHeader.match(/^bytes=(\d+)-(\d*)$/);
    if (m) {
      const start = Number(m[1]);
      const end = m[2] ? Math.min(Number(m[2]), total - 1) : total - 1;
      if (start >= 0 && start <= end && start < total) {
        const slice = bytes.subarray(start, end + 1);
        return withUnkernelIsolationHeaders(
          new Response(slice, {
            status: 206,
            headers: {
              ...baseHeaders,
              "content-range": `bytes ${start}-${end}/${total}`,
              "content-length": String(slice.byteLength),
            },
          }),
          extraHeaders,
        );
      }
      return withUnkernelIsolationHeaders(
        new Response(null, {
          status: 416,
          headers: { ...baseHeaders, "content-range": `bytes */${total}` },
        }),
        extraHeaders,
      );
    }
  }

  return withUnkernelIsolationHeaders(
    new Response(bytes, {
      status: 200,
      headers: { ...baseHeaders, "content-length": String(total) },
    }),
    extraHeaders,
  );
}

export async function proxyServiceRequest({
  request,
  targetUrl,
  serviceBinding = null,
  fetchFn = fetch,
  allowedHeaders = DEFAULT_ALLOWED_HEADERS,
  extraHeaders = {},
}) {
  const headers = new Headers();
  for (const name of allowedHeaders) {
    const v = request.headers.get(name);
    if (v) headers.set(name, v);
  }
  const hasBody = request.method !== "GET" && request.method !== "HEAD";
  const bodyBuf = hasBody ? await request.arrayBuffer() : undefined;
  if (bodyBuf) headers.set("content-length", String(bodyBuf.byteLength));

  const init = { method: request.method, headers, body: bodyBuf };
  const upstream = serviceBinding
    ? await serviceBinding.fetch(targetUrl, init)
    : await fetchFn(targetUrl, init);

  return withUnkernelIsolationHeaders(upstream, extraHeaders);
}

export function isSpaNavigationPath(pathname, method = "GET") {
  if (method !== "GET") return false;
  if (pathname === "/" || pathname === "/index.html") return true;
  if (
    pathname.startsWith("/api/") ||
    pathname.startsWith("/unkernel/") ||
    pathname.startsWith("/assets/")
  ) {
    return false;
  }
  return !/\.[a-zA-Z0-9]{2,6}$/.test(pathname);
}

export function rewriteSpaHtmlForUnkernel(
  html,
  { brandId, brandName, bootScriptUrl = "/unkernel/boot.mjs", bootTimeoutMs = 120000 },
) {
  let out = String(html || "");
  out = out.replace(
    /<meta\s+http-equiv="Content-Security-Policy"[^>]*trusted-types[^>]*>/i,
    "",
  );
  out = out.replace(
    /const\s+FAILED_AFTER_MS\s*=\s*\d+\s*;/,
    `const FAILED_AFTER_MS = ${bootTimeoutMs};`,
  );
  out = out.replace(
    /<script\s+type="module"\s+crossorigin\s+src="(\/assets\/main-[^"]+\.js)"><\/script>/i,
    `<meta name="unkernel-brand" content="${brandId}">` +
      `<meta name="unkernel-brand-name" content="${brandName}">` +
      `<meta name="unkernel-entry" content="$1">` +
      `<script type="module" src="${bootScriptUrl}"></script>`,
  );
  return out;
}
