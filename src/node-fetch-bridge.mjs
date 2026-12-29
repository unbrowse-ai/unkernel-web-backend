/**
 * Zero-Wasm `globalThis.fetch` implementation built on `node:http` (C++ llhttp).
 *
 * Inside `unkernel`, Node runs with `--jitless` to avoid V8 W^X JIT stalls under
 * aarch64->Wasm emulation. `--jitless` disables `WebAssembly`, which breaks Node's
 * built-in `undici` (`fetch`, `Headers`, `Response` all touch `WebAssembly` in Node 22).
 *
 * This bridge uses pure JS `PlainHeaders` + `PlainResponse` whenever `WebAssembly`
 * is absent (or native `Response` when available), applies HTTPS-to-alias rewrites,
 * tunnels mutations via `rpc-tunnel.mjs`, and handles `204`/`205`/`304` safely.
 */
import http from "node:http";
import { encodeRpcRequest, isNullBodyStatus } from "./rpc-tunnel.mjs";

export class PlainHeaders {
  constructor(init) {
    this._map = new Map();
    if (!init) return;
    if (init instanceof PlainHeaders || typeof init.forEach === "function") {
      init.forEach((v, k) => this.set(k, v));
    } else if (Array.isArray(init)) {
      for (const [k, v] of init) this.set(k, v);
    } else if (typeof init === "object") {
      for (const [k, v] of Object.entries(init)) {
        if (v !== undefined) this.set(k, Array.isArray(v) ? v.join(", ") : String(v));
      }
    }
  }
  set(k, v) {
    this._map.set(String(k).toLowerCase(), String(v));
  }
  get(k) {
    return this._map.get(String(k).toLowerCase()) ?? null;
  }
  has(k) {
    return this._map.has(String(k).toLowerCase());
  }
  delete(k) {
    this._map.delete(String(k).toLowerCase());
  }
  forEach(cb) {
    for (const [k, v] of this._map.entries()) cb(v, k, this);
  }
  entries() {
    return this._map.entries();
  }
  [Symbol.iterator]() {
    return this._map.entries();
  }
}

export class PlainResponse {
  constructor(body, init = {}) {
    this.status = Number(init.status ?? 200);
    this.statusText = String(init.statusText ?? "");
    this.ok = this.status >= 200 && this.status < 300;
    this.headers = init.headers instanceof PlainHeaders ? init.headers : new PlainHeaders(init.headers);
    if (isNullBodyStatus(this.status) || body == null) {
      this._buf = Buffer.alloc(0);
      this.body = null;
    } else if (Buffer.isBuffer(body)) {
      this._buf = body;
      this.body = body;
    } else if (typeof body === "string") {
      this._buf = Buffer.from(body, "utf8");
      this.body = this._buf;
    } else {
      this._buf = Buffer.from(body);
      this.body = this._buf;
    }
  }
  async text() {
    return this._buf.toString("utf8");
  }
  async json() {
    return JSON.parse(this._buf.toString("utf8"));
  }
  async arrayBuffer() {
    return this._buf.buffer.slice(this._buf.byteOffset, this._buf.byteOffset + this._buf.byteLength);
  }
  clone() {
    return new PlainResponse(Buffer.from(this._buf), {
      status: this.status,
      statusText: this.statusText,
      headers: this.headers,
    });
  }
}

export function createNodeHttpFetch({
  rewrites = [],
  useRpcTunnel = true,
  forcePlainResponse = false,
} = {}) {
  const canUseNativeResponse =
    !forcePlainResponse && typeof WebAssembly !== "undefined" && typeof Response === "function";

  return async function nodeHttpFetch(input, init = {}) {
    let raw =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;

    for (const [from, to] of rewrites) {
      if (raw.startsWith(from)) {
        raw = to + raw.slice(from.length);
        break;
      }
    }

    const u = new URL(raw);
    const isReqLike = input && typeof input === "object" && !(input instanceof URL) && "url" in input;
    const method = (init.method || (isReqLike ? input.method : "GET")).toUpperCase();
    const hdrs = new PlainHeaders(isReqLike ? input.headers : undefined);
    if (init.headers) {
      new PlainHeaders(init.headers).forEach((v, k) => hdrs.set(k, v));
    }

    let bodyBuf = null;
    if (method !== "GET" && method !== "HEAD") {
      const rawBody =
        init.body !== undefined
          ? init.body
          : isReqLike && typeof input.clone === "function"
            ? await input.clone().arrayBuffer()
            : null;
      if (rawBody != null) {
        if (typeof rawBody === "string") bodyBuf = Buffer.from(rawBody, "utf8");
        else if (rawBody instanceof ArrayBuffer) bodyBuf = Buffer.from(rawBody);
        else if (ArrayBuffer.isView(rawBody)) {
          bodyBuf = Buffer.from(rawBody.buffer, rawBody.byteOffset, rawBody.byteLength);
        } else {
          bodyBuf = Buffer.from(String(rawBody), "utf8");
        }
        hdrs.set("content-length", String(bodyBuf.byteLength));
      }
    }

    const plainHeaders = {};
    hdrs.forEach((v, k) => {
      plainHeaders[k] = v;
    });

    const encoded = useRpcTunnel
      ? encodeRpcRequest({
          method,
          path: `${u.pathname}${u.search}`,
          headers: plainHeaders,
          body: bodyBuf,
        })
      : {
          method,
          path: `${u.pathname}${u.search}`,
          headers: plainHeaders,
          body: bodyBuf,
        };

    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          hostname: u.hostname,
          port: u.port ? Number(u.port) : 80,
          path: encoded.path,
          method: encoded.method,
          headers: encoded.headers,
        },
        (res) => {
          const chunks = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () => {
            const status = res.statusCode || 500;
            const nullBody = isNullBodyStatus(status);
            const buf = nullBody ? null : Buffer.concat(chunks);
            if (canUseNativeResponse) {
              const resHeaders = new Headers();
              for (const [k, v] of Object.entries(res.headers)) {
                if (v !== undefined) {
                  resHeaders.set(k, Array.isArray(v) ? v.join(", ") : v);
                }
              }
              resolve(
                new Response(buf, {
                  status,
                  statusText: res.statusMessage || "",
                  headers: resHeaders,
                }),
              );
            } else {
              resolve(
                new PlainResponse(buf, {
                  status,
                  statusText: res.statusMessage || "",
                  headers: res.headers,
                }),
              );
            }
          });
        },
      );
      req.on("error", reject);
      if (init.signal) {
        if (init.signal.aborted) {
          req.destroy(init.signal.reason || new Error("Aborted"));
          return;
        }
        init.signal.addEventListener(
          "abort",
          () => req.destroy(init.signal.reason || new Error("Aborted")),
          { once: true },
        );
      }
      if (encoded.body) req.write(encoded.body);
      req.end();
    });
  };
}

export function installNodeHttpFetch(opts) {
  const fn = createNodeHttpFetch(opts);
  // Use defineProperty so Node 22's lazy `globalThis.fetch` getter doesn't load `undici` under --jitless.
  Object.defineProperty(globalThis, "fetch", {
    value: fn,
    writable: true,
    configurable: true,
    enumerable: true,
  });
  return fn;
}
