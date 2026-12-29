import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
const execFileAsync = promisify(execFile);
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { decodeRpcRequest } from "../src/rpc-tunnel.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE_PATH = path.resolve(__dirname, "../src/node-fetch-bridge.mjs");

test("node-fetch-bridge runs under real `node --jitless` (WebAssembly undefined) for GET, POST, 204, 400, and AbortSignal", async () => {
  const seen = [];
  const server = http.createServer((req, res) => {
    const webReq = new Request(`http://127.0.0.1${req.url}`, {
      method: req.method,
      headers: req.headers,
    });
    const decoded = decodeRpcRequest(webReq);
    seen.push({
      rawMethod: req.method,
      rawPath: req.url,
      method: decoded.method,
      targetPath: decoded.targetPath,
      body: decoded.body ? new TextDecoder().decode(decoded.body) : "",
    });

    if (decoded.method === "GET" && decoded.targetPath === "/v1/catalog") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, items: ["alpha"] }));
      return;
    }
    if (decoded.method === "POST" && decoded.targetPath === "/account/code") {
      const parsed = JSON.parse(new TextDecoder().decode(decoded.body));
      if (!parsed.email.includes("@")) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "invalid email" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ sent: true, email: parsed.email }));
      return;
    }
    if (decoded.method === "POST" && decoded.targetPath === "/v1/billing/settle") {
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();

  try {
    const script = `
      import assert from "node:assert/strict";
      import { createNodeHttpFetch, PlainResponse } from ${JSON.stringify(BRIDGE_PATH)};
      const nodeFetch = createNodeHttpFetch({
        rewrites: [["https://services.example.test", "http://127.0.0.1:${port}"]],
        useRpcTunnel: true,
        forcePlainResponse: true,
      });

      const r1 = await nodeFetch("https://services.example.test/v1/catalog");
      assert.equal(r1 instanceof PlainResponse, true);
      assert.equal(r1.status, 200);
      assert.deepEqual(await r1.json(), { ok: true, items: ["alpha"] });

      const r2 = await nodeFetch("https://services.example.test/account/code", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: "dev@unbrowse.ai", brand: "alpha" }),
      });
      assert.equal(r2.status, 200);
      assert.deepEqual(await r2.json(), { sent: true, email: "dev@unbrowse.ai" });

      // 204 No Content must NOT throw Response constructor error
      const r3 = await nodeFetch("https://services.example.test/v1/billing/settle", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ callId: "c1" }),
      });
      assert.equal(r3.status, 204);
      assert.equal(await r3.text(), "");

      const r4 = await nodeFetch("https://services.example.test/account/code", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: "bad", brand: "alpha" }),
      });
      assert.equal(r4.status, 400);

      // Aborted signal rejects cleanly
      const ctl = new AbortController();
      ctl.abort(new Error("cancelled"));
      await assert.rejects(() => nodeFetch("https://services.example.test/v1/catalog", { signal: ctl.signal }), /cancelled/);
      console.log("JITLESS_PASS");
    `;

    const { stdout: out } = await execFileAsync(
      process.execPath,
      ["--input-type=module", "-e", script],
      { encoding: "utf8" },
    );
    assert.match(out, /JITLESS_PASS/);
    assert.equal(seen.length, 4);
    assert.equal(seen[1].rawMethod, "GET");
    assert.equal(seen[1].rawPath, "/_rpc");
    assert.equal(seen[1].method, "POST");
    assert.equal(seen[2].targetPath, "/v1/billing/settle");
  } finally {
    await new Promise((r) => server.close(r));
  }
});
