# @unbrowse/unkernel-web-backend

**Broke and can't afford Cloudflare Containers, Daytona, or E2B sandboxes? Make your users' browser tabs pay the compute bill.**

`@unbrowse/unkernel-web-backend` is a drop-in library by [Unbrowse](https://unbrowse.ai) that runs your Bun/Node HTTP, WebSocket, and SQLite backend inside [`pithings/unkernel`](https://github.com/pithings/unkernel) (a real Linux 7.x kernel compiled to WebAssembly) directly inside the user's browser tab.

Host static files on Cloudflare Workers free tier. Pay **$0.00/month** for per-user sandboxes, containers, and SQLite storage.

## Why this exists

Every AI app and local-first tool hits the same wall: spinning up one container or sandbox per user on Cloudflare Containers, Fly.io, Daytona, or E2B burns cash before you even have revenue.

`unkernel` already boots real Alpine Linux + Node 24 + SQLite in the browser, but porting a real desktop or Electron server into it hits five nasty traps:

1. **`node --jitless` breaks `fetch()`:** Inside an aarch64-to-Wasm emulator, V8 runs best with `--jitless`, which disables `WebAssembly` and crashes Node's built-in `undici` `fetch()` (`ReferenceError: WebAssembly is not defined`).
2. **`unkernel` `fetchRoutes` rejects `POST`/`PUT`/`PATCH`/`DELETE` with `405`:** It only allows `GET`/`HEAD` with empty bodies, so calling external APIs without running a paid Wisp proxy fails.
3. **`HTTP 204 No Content` crashes `new Response(buf, { status: 204 })`:** Any empty-body `204`/`205`/`304` throws unless explicitly given `null`.
4. **Cloudflare static assets return `200` instead of `206 Partial Content`:** `unkernel` requires HTTP Range support on `*.erofs` distro images, and Worker-to-Worker `fetch` hits Cloudflare Error `1042` without Service Bindings.
5. **Bun backends use `bun:sqlite` and `Bun.serve`:** You shouldn't have to rewrite your Electron or desktop server just to run it in the browser.

This library solves all five in one tested package and exposes drop-in APIs compatible with Cloudflare Containers, Daytona/E2B Sandboxes, and tRPC.

## Drop-in APIs

### 1. Cloudflare Containers / Durable Object drop-in

Keep the exact `container.getTcpPort(port).fetch(...)` call shape without paying for Cloudflare Containers:

```js
import { createUnkernelContainer } from "@unbrowse/unkernel-web-backend/dropin-adapters";

const container = createUnkernelContainer(vm, { defaultPort: 3001 });
const res = await container.getTcpPort(3001).fetch("http://container/health");
```

### 2. Daytona / E2B Sandbox drop-in

Run commands, read/write files, and hit preview ports inside the user's browser tab for $0:

```js
import { createUnkernelSandbox } from "@unbrowse/unkernel-web-backend/dropin-adapters";

const sandbox = createUnkernelSandbox(vm);
const out = await sandbox.process.executeCommand("node -v", "/data/workspace");
await sandbox.fs.writeFile("/data/workspace/hello.txt", "zero server bill");
const preview = sandbox.getPreviewLink(3001);
const health = await preview.fetch("/health");
```

### 3. tRPC-style typed RPC

Call guest procedures like plain async functions over `vm.fetch()`:

```js
import {
  createUnkernelRouter,
  createUnkernelClient,
} from "@unbrowse/unkernel-web-backend/dropin-adapters";

// Inside the guest server
const router = createUnkernelRouter({
  sum: ({ a, b }) => ({ total: a + b }),
});

// In the browser UI
const client = createUnkernelClient({
  fetch: (url, init) => vm.fetch(url, init),
  baseUrl: "http://127.0.0.1:3001/rpc",
});

const { total } = await client.sum({ a: 2, b: 3 });
```

### 4. Drop-in Bun/Node backend inside browser `unkernel`

Bundle your existing Bun server (`bun:sqlite` + `Bun.serve` + WebSockets) into a single Node 24 ESM file:

```js
import { installBunGlobalShim } from "@unbrowse/unkernel-web-backend/bun-serve-shim";
import { installNodeHttpFetch } from "@unbrowse/unkernel-web-backend/node-fetch-bridge";

installNodeHttpFetch({
  rewrites: [["https://api.yourapp.com", "http://api.local"]],
  useRpcTunnel: true,
});
installBunGlobalShim();
```

Boot it in the browser before your React/Vue/Svelte SPA loads:

```ts
import { bootUnkernelBackend } from "@unbrowse/unkernel-web-backend/browser-boot";

await bootUnkernelBackend({
  brandId: "myapp",
  brandName: "MyApp",
  entryUrl: "/assets/main.js",
  serviceProxies: {
    "api.local": "/unkernel/services",
  },
});
```

And wire the free Cloudflare Worker edge helpers (`serveRangeAsset`, `proxyServiceRequest`, `isSpaNavigationPath`, `rewriteSpaHtmlForUnkernel`) from `@unbrowse/unkernel-web-backend/cloudflare-edge`.

## Modules

| Import path | Purpose |
| --- | --- |
| `@unbrowse/unkernel-web-backend/dropin-adapters` | Cloudflare Containers/DO, Daytona/E2B Sandbox, and tRPC-style RPC adapters |
| `@unbrowse/unkernel-web-backend/browser-boot` | Boots `unkernel`, installs Alpine `/usr/bin/node` once onto a 256 MiB persistent browser disk, bridges `window.fetch` and `fetchRoutes` `/_rpc` |
| `@unbrowse/unkernel-web-backend/node-fetch-bridge` | Zero-Wasm `node:http` `fetch` replacement safe under `node --jitless` |
| `@unbrowse/unkernel-web-backend/rpc-tunnel` | Pure `GET /_rpc` encoder/decoder for `POST`/`PUT`/`PATCH`/`DELETE` over `fetchRoutes` |
| `@unbrowse/unkernel-web-backend/sqlite-shim` | Drop-in `bun:sqlite` shim backed by Node 22/24 `node:sqlite` (`DatabaseSync`) |
| `@unbrowse/unkernel-web-backend/bun-serve-shim` | `Bun.serve` (HTTP, SSE, `204`, RFC 6455 WebSockets) and `Bun.*` helpers on plain Node |
| `@unbrowse/unkernel-web-backend/cloudflare-edge` | HTTP `206` Range serving for `*.erofs`, Service-Binding proxy, SPA route rewriter, COOP/COEP headers |

## Running tests

```bash
node --experimental-sqlite --test tests/*.test.mjs
```

## License

MIT — built by [Unbrowse](https://unbrowse.ai).
