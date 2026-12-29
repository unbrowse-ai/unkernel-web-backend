/**
 * Drop-in zero-cost adapters backed by browser `unkernel`:
 *
 * 1. `createUnkernelContainer(vm)` — Drop-in Cloudflare Containers / Durable Object `Container` API
 *    (`running`, `start`, `getTcpPort(port).fetch`, `fetch`, `exec`, `stop`).
 * 2. `createUnkernelSandbox(vm)` — Drop-in Daytona / E2B Sandbox API
 *    (`process.executeCommand`, `fs.readFile/writeFile/listDir/deleteFile`, `getPreviewLink(port)`).
 * 3. `createUnkernelRouter(procedures)` + `createUnkernelClient(transport)` — tRPC-style typed RPC
 *    over `vm.fetch()` with automatic JSON serialization and error propagation.
 */

/**
 * Drop-in Cloudflare Containers / Durable Object `Container` adapter backed by an `unkernel` VM.
 */
export function createUnkernelContainer(vm, { defaultPort = 3001, startCommand = null } = {}) {
  let running = Boolean(vm);
  const normalizeUrl = (port, input) => {
    if (typeof input === "string") {
      if (/^https?:\/\//.test(input)) {
        const u = new URL(input);
        return `http://127.0.0.1:${port}${u.pathname}${u.search}`;
      }
      return `http://127.0.0.1:${port}${input.startsWith("/") ? input : `/${input}`}`;
    }
    const u = new URL(input.url);
    return `http://127.0.0.1:${port}${u.pathname}${u.search}`;
  };

  return {
    get running() {
      return running;
    },
    async start(opts = {}) {
      if (startCommand && vm.exec) {
        await vm.exec("sh", ["-c", startCommand], { user: "root", env: opts.env });
      }
      running = true;
    },
    getTcpPort(port = defaultPort) {
      return {
        fetch(input, init) {
          return vm.fetch(normalizeUrl(port, input), init);
        },
      };
    },
    fetch(input, init) {
      return vm.fetch(normalizeUrl(defaultPort, input), init);
    },
    exec(cmd, args = [], opts = {}) {
      return vm.exec(cmd, args, opts);
    },
    async stop() {
      running = false;
      if (typeof vm.close === "function") await vm.close();
      else if (typeof vm.terminate === "function") await vm.terminate();
    },
  };
}

/**
 * Drop-in Daytona / E2B Sandbox adapter backed by an `unkernel` VM ($0 server cost).
 */
export function createUnkernelSandbox(vm) {
  const shQuote = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;

  return {
    process: {
      async executeCommand(command, cwd = "/data/workspace", env = undefined) {
        const full = cwd ? `mkdir -p ${shQuote(cwd)} && cd ${shQuote(cwd)} && ${command}` : command;
        const res = await vm.exec("sh", ["-c", full], { user: "root", ...(env ? { env } : {}) });
        return {
          exitCode: res.exitCode ?? 0,
          result: res.stdout ?? "",
          stdout: res.stdout ?? "",
          stderr: res.stderr ?? "",
        };
      },
    },
    fs: {
      async writeFile(filePath, content) {
        const b64 =
          typeof Buffer !== "undefined"
            ? Buffer.from(content).toString("base64")
            : btoa(typeof content === "string" ? content : String.fromCharCode(...new Uint8Array(content)));
        const dir = filePath.includes("/") ? filePath.slice(0, filePath.lastIndexOf("/")) || "/" : ".";
        const res = await vm.exec(
          "sh",
          ["-c", `mkdir -p ${shQuote(dir)} && printf %s ${shQuote(b64)} | base64 -d > ${shQuote(filePath)}`],
          { user: "root" },
        );
        if ((res.exitCode ?? 0) !== 0) {
          throw new Error(`writeFile failed (${res.exitCode}): ${res.stderr}`);
        }
      },
      async readFile(filePath) {
        const res = await vm.exec("sh", ["-c", `cat ${shQuote(filePath)}`], { user: "root" });
        if ((res.exitCode ?? 0) !== 0) {
          throw new Error(`readFile failed (${res.exitCode}): ${res.stderr}`);
        }
        return res.stdout ?? "";
      },
      async listDir(dirPath = ".") {
        const res = await vm.exec("sh", ["-c", `ls -1A ${shQuote(dirPath)}`], { user: "root" });
        if ((res.exitCode ?? 0) !== 0) return [];
        return (res.stdout ?? "")
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter(Boolean);
      },
      async deleteFile(filePath) {
        await vm.exec("sh", ["-c", `rm -rf ${shQuote(filePath)}`], { user: "root" });
      },
    },
    getPreviewLink(port = 3001) {
      return {
        url: `http://127.0.0.1:${port}`,
        fetch(path = "/", init) {
          const p = path.startsWith("/") ? path : `/${path}`;
          return vm.fetch(`http://127.0.0.1:${port}${p}`, init);
        },
      };
    },
  };
}

/**
 * tRPC-style lightweight RPC router that runs inside the `unkernel` guest (or any Fetch handler).
 */
export function createUnkernelRouter(procedures, { basePath = "/rpc" } = {}) {
  const prefix = basePath.endsWith("/") ? basePath.slice(0, -1) : basePath;
  return {
    procedures,
    async handle(request) {
      const url = new URL(request.url);
      if (!url.pathname.startsWith(`${prefix}/`)) return null;
      const name = url.pathname.slice(prefix.length + 1);
      const fn = procedures[name];
      if (typeof fn !== "function") {
        return Response.json({ ok: false, error: `Unknown procedure: ${name}` }, { status: 404 });
      }
      try {
        const input =
          request.method === "GET"
            ? url.searchParams.has("input")
              ? JSON.parse(url.searchParams.get("input"))
              : undefined
            : await request.json().catch(() => undefined);
        const data = await fn(input, { request });
        return Response.json({ ok: true, data }, { status: 200 });
      } catch (err) {
        return Response.json(
          { ok: false, error: err?.message || String(err) },
          { status: err?.status || 400 },
        );
      }
    },
  };
}

/**
 * tRPC-style Proxy client: `await client.myProcedure({ ... })` over any `fetch` / `vm.fetch` / Container.
 */
export function createUnkernelClient({
  fetch: fetchFn,
  baseUrl = "http://127.0.0.1:3001/rpc",
} = {}) {
  const base = baseUrl.endsWith("/") ? baseUrl.slice(0, -1) : baseUrl;
  return new Proxy(
    {},
    {
      get(_target, prop) {
        if (typeof prop !== "string" || prop === "then") return undefined;
        return async (input) => {
          const res = await fetchFn(`${base}/${encodeURIComponent(prop)}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(input ?? null),
          });
          const payload = await res.json().catch(() => ({}));
          if (!res.ok || payload.ok === false) {
            throw new Error(payload.error || `RPC ${prop} failed (${res.status})`);
          }
          return payload.data;
        };
      },
    },
  );
}
