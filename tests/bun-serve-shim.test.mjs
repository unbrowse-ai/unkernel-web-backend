import test from "node:test";
import assert from "node:assert/strict";
import { bunServe, installBunGlobalShim } from "../src/bun-serve-shim.mjs";

test("bun-serve-shim handles HTTP GET/POST/204/SSE and RFC 6455 WebSockets", async () => {
  const srv = bunServe({
    port: 0,
    hostname: "127.0.0.1",
    websocket: {
      open(ws) {
        ws.send(`hello:${ws.data.tag}`);
      },
      message(ws, msg) {
        ws.send(`echo:${msg}`);
      },
    },
    async fetch(req, server) {
      const u = new URL(req.url);
      if (u.pathname === "/ws" && req.headers.get("upgrade")?.toLowerCase() === "websocket") {
        if (server.upgrade(req, { data: { tag: "alpha" } })) return undefined;
      }
      if (u.pathname === "/204") return new Response(null, { status: 204 });
      if (u.pathname === "/echo" && req.method === "POST") {
        return Response.json({ got: await req.json() });
      }
      if (u.pathname === "/sse") {
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("data: one\n\n"));
            controller.enqueue(new TextEncoder().encode("data: two\n\n"));
            controller.close();
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }
      return Response.json({ ok: true });
    },
  });

  await new Promise((r) => setTimeout(r, 50));
  const base = `http://127.0.0.1:${srv.port}`;

  try {
    const r1 = await fetch(`${base}/`);
    assert.equal(r1.status, 200);
    assert.deepEqual(await r1.json(), { ok: true });

    const r2 = await fetch(`${base}/204`);
    assert.equal(r2.status, 204);

    const r3 = await fetch(`${base}/echo`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ n: 42 }),
    });
    assert.deepEqual(await r3.json(), { got: { n: 42 } });

    const r4 = await fetch(`${base}/sse`);
    assert.equal(r4.status, 200);
    assert.equal(await r4.text(), "data: one\n\ndata: two\n\n");

    const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/ws`);
    const msgs = [];
    await new Promise((resolve, reject) => {
      ws.onmessage = (ev) => {
        msgs.push(String(ev.data));
        if (msgs.length === 1) ws.send("ping");
        if (msgs.length === 2) {
          ws.close();
          resolve();
        }
      };
      ws.onerror = () => reject(new Error("WebSocket error"));
      setTimeout(() => reject(new Error("WebSocket timeout")), 3000);
    });
    assert.deepEqual(msgs, ["hello:alpha", "echo:ping"]);
  } finally {
    await srv.stop();
  }
});

test("installBunGlobalShim provides SHA256 and semver helpers", () => {
  const bun = installBunGlobalShim({ yamlParse: (s) => ({ raw: s }) });
  assert.equal(bun.semver.order("1.4.0", "1.3.9"), 1);
  assert.equal(bun.semver.order("1.3.4", "1.3.4"), 0);
  assert.equal(bun.SHA256.hash("abc", "hex").length, 64);
});
