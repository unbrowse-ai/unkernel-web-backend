import test from "node:test";
import assert from "node:assert/strict";
import {
  createUnkernelClient,
  createUnkernelContainer,
  createUnkernelRouter,
  createUnkernelSandbox,
} from "../src/dropin-adapters.mjs";

test("createUnkernelContainer matches Cloudflare Containers / DO getTcpPort(port).fetch API", async () => {
  const seen = [];
  const fakeVm = {
    async fetch(url, init) {
      seen.push({ url, method: init?.method || "GET" });
      return Response.json({ ok: true, url });
    },
    async exec(cmd, args) {
      return { exitCode: 0, stdout: `${cmd}:${args.join(" ")}`, stderr: "" };
    },
  };

  const container = createUnkernelContainer(fakeVm, { defaultPort: 3001 });
  assert.equal(container.running, true);
  const res = await container.getTcpPort(3001).fetch("http://container/health");
  assert.equal(res.status, 200);
  assert.equal(seen[0].url, "http://127.0.0.1:3001/health");
  await container.stop();
  assert.equal(container.running, false);
});

test("createUnkernelSandbox matches Daytona / E2B process + fs + previewLink API", async () => {
  const files = new Map();
  const fakeVm = {
    async exec(_cmd, args) {
      const sh = args[1] || "";
      if (sh.includes("base64 -d >")) {
        const m = sh.match(/printf %s '([^']+)' \| base64 -d > '([^']+)'/);
        files.set(m[2], Buffer.from(m[1], "base64").toString("utf8"));
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (sh.startsWith("cat ")) {
        const p = sh.slice(5, -1);
        return files.has(p)
          ? { exitCode: 0, stdout: files.get(p), stderr: "" }
          : { exitCode: 1, stdout: "", stderr: "ENOENT" };
      }
      if (sh.startsWith("ls -1A ")) {
        return { exitCode: 0, stdout: [...files.keys()].join("\n"), stderr: "" };
      }
      return { exitCode: 0, stdout: "ran:" + sh, stderr: "" };
    },
    async fetch(url) {
      return Response.json({ preview: url });
    },
  };

  const sandbox = createUnkernelSandbox(fakeVm);
  const cmdRes = await sandbox.process.executeCommand("echo hi", "/data/work");
  assert.equal(cmdRes.exitCode, 0);
  assert.match(cmdRes.stdout, /echo hi/);

  await sandbox.fs.writeFile("/data/work/hello.txt", "hello world");
  assert.equal(await sandbox.fs.readFile("/data/work/hello.txt"), "hello world");
  assert.deepEqual(await sandbox.fs.listDir("/data/work"), ["/data/work/hello.txt"]);

  const preview = sandbox.getPreviewLink(3001);
  const r = await preview.fetch("/health");
  assert.deepEqual(await r.json(), { preview: "http://127.0.0.1:3001/health" });
});

test("createUnkernelRouter + createUnkernelClient provide tRPC-style typed RPC over fetch", async () => {
  const router = createUnkernelRouter({
    add: ({ a, b }) => ({ sum: a + b }),
    fail: () => {
      throw new Error("bad input");
    },
  });

  const client = createUnkernelClient({
    fetch: (url, init) => router.handle(new Request(url, init)),
  });

  assert.deepEqual(await client.add({ a: 2, b: 3 }), { sum: 5 });
  await assert.rejects(() => client.fail({}), /bad input/);
  await assert.rejects(() => client.missing({}), /Unknown procedure: missing/);
});
