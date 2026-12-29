/**
 * Pure HTTP RPC tunnel encoder/decoder for `pithings/unkernel` `fetchRoutes`.
 *
 * `unkernel`'s `fetchRoutes` rejects non-GET/HEAD requests with `405` and any
 * request carrying `Content-Length > 0` with `400`. Tunneling mutations over
 * `GET /_rpc` headers lets any guest HTTP client perform full REST calls
 * (`POST`, `PUT`, `PATCH`, `DELETE`) with zero Wisp server and $0 compute cost.
 */

export const RPC_PATH = "/_rpc";
export const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

export const DEFAULT_ALLOWED_HEADERS = [
  "content-type",
  "authorization",
  "accept",
  "x-device-id",
  "idempotency-key",
  "user-agent",
  "x-api-key",
  "anthropic-version",
  "anthropic-beta",
  "referer",
];

export function isNullBodyStatus(status) {
  return NULL_BODY_STATUSES.has(Number(status));
}

export function bytesToBase64(bytes) {
  if (typeof Buffer !== "undefined") {
    return Buffer.from(bytes).toString("base64");
  }
  let bin = "";
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  for (let i = 0; i < u8.length; i++) bin += String.fromCharCode(u8[i]);
  return btoa(bin);
}

export function base64ToBytes(b64) {
  if (typeof Buffer !== "undefined") {
    return new Uint8Array(Buffer.from(b64, "base64"));
  }
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/**
 * Encodes an outgoing guest HTTP request. GET/HEAD pass through directly;
 * POST/PUT/PATCH/DELETE are encoded into `GET /_rpc` with base64 headers/body.
 */
export function encodeRpcRequest({ method, path, headers = {}, body = null }) {
  const upper = String(method || "GET").toUpperCase();
  if (upper === "GET" || upper === "HEAD") {
    return { method: upper, path, headers: { ...headers }, body: null };
  }
  const outHeaders = {
    "x-rpc-method": upper,
    "x-rpc-path": path,
    "x-rpc-headers": bytesToBase64(new TextEncoder().encode(JSON.stringify(headers))),
  };
  if (body != null && body.byteLength > 0) {
    outHeaders["x-rpc-body"] = bytesToBase64(body);
  }
  return { method: "GET", path: RPC_PATH, headers: outHeaders, body: null };
}

/**
 * Decodes an incoming `fetchRoutes` Request on the host/browser side back into
 * the real `{ method, targetPath, headers, body }` to forward to the edge Worker.
 */
export function decodeRpcRequest(req, allowedHeaders = DEFAULT_ALLOWED_HEADERS) {
  const allowed = new Set(allowedHeaders.map((h) => h.toLowerCase()));
  const u = new URL(req.url);
  const headers = new Headers();

  if (u.pathname === RPC_PATH && req.headers.get("x-rpc-method")) {
    const method = (req.headers.get("x-rpc-method") || "POST").toUpperCase();
    const targetPath = req.headers.get("x-rpc-path") || "/";
    const rawHdrs = req.headers.get("x-rpc-headers");
    if (rawHdrs) {
      try {
        const parsed = JSON.parse(new TextDecoder().decode(base64ToBytes(rawHdrs)));
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof v === "string" && allowed.has(k.toLowerCase())) {
            headers.set(k, v);
          }
        }
      } catch {}
    }
    const rawBody = req.headers.get("x-rpc-body");
    const body = rawBody ? base64ToBytes(rawBody) : undefined;
    return { method, targetPath, headers, body, tunneled: true };
  }

  for (const name of allowed) {
    const v = req.headers.get(name);
    if (v) headers.set(name, v);
  }
  return {
    method: req.method.toUpperCase(),
    targetPath: `${u.pathname}${u.search}`,
    headers,
    body: undefined,
    tunneled: false,
  };
}
