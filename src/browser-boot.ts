/**
 * Reusable browser bootstrapper for zero-cost `unkernel` web backends.
 *
 * Boots `pithings/unkernel` (`unkernel.wasm` + `alpine.erofs`), installs real
 * Alpine `/usr/bin/node` once onto a persistent 256 MiB browser disk, launches
 * the shimmed Node backend with `--jitless`, bridges `window.fetch` -> `vm.fetch()`
 * and `fetchRoutes` `/_rpc` -> Worker Service-Binding proxies, then imports the
 * real SPA entry module.
 */
import { createKernel, fetchRoutes, MemoryFs } from "unkernel/web";
import { decodeRpcRequest } from "./rpc-tunnel.mjs";

export interface UnkernelBrowserBootOptions {
  readonly brandId: string;
  readonly brandName: string;
  readonly entryUrl: string;
  readonly guestPort?: number;
  readonly memoryMiB?: number;
  readonly diskSizeBytes?: number;
  readonly serverBundleUrl?: string;
  readonly kernelUrl?: string;
  readonly distroUrl?: string;
  readonly apkProxyPrefix?: string;
  readonly serviceProxies?: Readonly<Record<string, string>>;
  readonly guestEnv?: Readonly<Record<string, string>>;
  readonly apiPathPrefixes?: readonly string[];
  readonly excludedPrefixes?: readonly string[];
  readonly onProgress?: (message: string) => void;
}

const DEFAULT_API_PREFIXES = ["/api/", "/health", "/release", "/ag-ui", "/v1/"];
const DEFAULT_EXCLUDED_PREFIXES = ["/api/web-workspace/", "/unkernel/"];

export async function bootUnkernelBackend(opts: UnkernelBrowserBootOptions) {
  const guestPort = opts.guestPort ?? 3001;
  const guestOrigin = `http://127.0.0.1:${guestPort}`;
  const origin = window.location.origin;
  const nativeFetch = window.fetch.bind(window);
  const apiPrefixes = opts.apiPathPrefixes ?? DEFAULT_API_PREFIXES;
  const excludedPrefixes = opts.excludedPrefixes ?? DEFAULT_EXCLUDED_PREFIXES;

  opts.onProgress?.(`Starting ${opts.brandName}…`);

  const serverBytesPromise = nativeFetch(
    opts.serverBundleUrl ?? "/unkernel/server.node.mjs",
  ).then((r) => {
    if (!r.ok) throw new Error(`Failed to load workspace bundle (${r.status})`);
    return r.arrayBuffer().then((b) => new Uint8Array(b));
  });

  const makeProxyRoute = (prefix: string) => async (req: Request) => {
    const decoded = decodeRpcRequest(req);
    const target = `${origin}${prefix}${decoded.targetPath}`;
    const res = await nativeFetch(target, {
      method: decoded.method,
      headers: decoded.headers,
      body: decoded.body,
    });
    console.log(
      "[unkernel-net]",
      decoded.method,
      new URL(req.url).hostname + decoded.targetPath,
      "->",
      res.status,
    );
    return res;
  };

  const routes: Record<string, string | ((req: Request) => Promise<Response>)> = {
    "dl-cdn.alpinelinux.org": `${origin}${opts.apkProxyPrefix ?? "/unkernel/apk"}`,
  };
  for (const [alias, prefix] of Object.entries(opts.serviceProxies ?? {})) {
    routes[alias] = makeProxyRoute(prefix);
  }

  const net = fetchRoutes(undefined, routes);
  const serverBytes = await serverBytesPromise;
  const appFs = new MemoryFs({ "server.node.mjs": serverBytes });

  const vm = await createKernel({
    kernel: opts.kernelUrl ?? "/unkernel/unkernel.wasm",
    distro: opts.distroUrl ?? "/unkernel/distro/alpine.erofs",
    memoryMiB: opts.memoryMiB ?? 384,
    net,
    mounts: { "/opt/app": appFs },
    disks: [
      {
        kind: "data",
        template: "bundled",
        name: `${opts.brandId}-workspace-v2`,
        size: opts.diskSizeBytes ?? 256 * 1024 * 1024,
      },
    ],
  });

  // Bypass alpine.erofs's stub `node` script by checking `apk info -e nodejs` and `/usr/bin/node`.
  const nodeCheck = await vm.exec("sh", [
    "-c",
    "apk info -e nodejs >/dev/null 2>&1 && test -x /usr/bin/node",
  ]);
  if (nodeCheck.exitCode !== 0) {
    opts.onProgress?.(
      `Setting up ${opts.brandName} in this browser (first time only)…`,
    );
    const install = await vm.exec(
      "sh",
      [
        "-c",
        "sed -i 's|https://dl-cdn.alpinelinux.org|http://dl-cdn.alpinelinux.org|g' /etc/apk/repositories && apk update && apk add --no-cache nodejs",
      ],
      { user: "root" },
    );
    const verifyNode = await vm.exec("sh", ["-c", "/usr/bin/node -v"]);
    if (verifyNode.exitCode !== 0) {
      throw new Error(
        `Could not finish first-time setup (exitCode=${install.exitCode}): ${install.stdout}\n${install.stderr}`,
      );
    }
    console.log("[unkernel-boot] node installed:", verifyNode.stdout.trim());
  }

  opts.onProgress?.(`Opening ${opts.brandName}…`);

  await vm.exec(
    "sh",
    [
      "-c",
      "mkdir -p /data/workspace/data && (/usr/bin/node --jitless /opt/app/server.node.mjs >/tmp/server.log 2>&1 &) && sleep 0.2",
    ],
    {
      user: "root",
      env: {
        UNKERNEL_FETCH_BRIDGE: "1",
        SERVER_PORT: String(guestPort),
        SERVER_HOST: "127.0.0.1",
        WORKSPACE_HOME: "/data/workspace",
        NODE_OPTIONS: "--max-old-space-size=256",
        ...(opts.guestEnv ?? {}),
      },
    },
  );

  // Wait for guest /health -> 200
  const deadline = Date.now() + 30_000;
  let healthy = false;
  while (Date.now() < deadline) {
    try {
      const res = await vm.fetch(`${guestOrigin}/health`);
      if (res.ok) {
        healthy = true;
        break;
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  if (!healthy) {
    const logRes = await vm.exec("sh", ["-c", "cat /tmp/server.log 2>&1 || true"], {
      user: "root",
    });
    console.error("[unkernel-server-log]", logRes.stdout, logRes.stderr);
    throw new Error("The workspace took too long to start.");
  }

  // Bridge window.fetch for same-origin API routes directly into unkernel.
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const rawUrl =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    let u: URL;
    try {
      u = new URL(rawUrl, origin);
    } catch {
      return nativeFetch(input, init);
    }
    if (
      u.origin !== origin ||
      excludedPrefixes.some((p) => u.pathname.startsWith(p)) ||
      (u.pathname !== "/api" && !apiPrefixes.some((p) => u.pathname.startsWith(p)))
    ) {
      return nativeFetch(input, init);
    }
    const guestUrl = `${guestOrigin}${u.pathname}${u.search}`;
    if (input instanceof Request) {
      const method = init?.method ?? input.method;
      const body =
        init?.body !== undefined
          ? init.body
          : method !== "GET" && method !== "HEAD"
            ? await input.clone().arrayBuffer()
            : undefined;
      return vm.fetch(guestUrl, {
        method,
        headers: init?.headers ?? input.headers,
        body,
        signal: init?.signal ?? input.signal,
      });
    }
    return vm.fetch(guestUrl, init);
  };

  (window as unknown as Record<string, unknown>).__UNKERNEL_VM__ = vm;
  await import(/* @vite-ignore */ opts.entryUrl);
  return vm;
}
