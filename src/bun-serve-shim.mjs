/**
 * Minimal `globalThis.Bun` polyfill for running Bun servers (`Bun.serve`, `Bun.file`,
 * `Bun.write`, `Bun.which`, `Bun.spawn`, `Bun.SHA256`, `Bun.semver`, `Bun.YAML`) on
 * plain Node 22/24 inside browser `unkernel`.
 */
import { spawn as nodeSpawn, spawnSync as nodeSpawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { Readable } from "node:stream";
import { isNullBodyStatus } from "./rpc-tunnel.mjs";

const MIME_BY_EXT = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
  ".wasm": "application/wasm",
};

export function createBunFile(filePath) {
  const ext = Object.keys(MIME_BY_EXT).find((e) => filePath.endsWith(e));
  return {
    type: ext ? MIME_BY_EXT[ext] : "application/octet-stream",
    async text() {
      return fs.promises.readFile(filePath, "utf8");
    },
    async arrayBuffer() {
      const buf = await fs.promises.readFile(filePath);
      return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    },
    stream() {
      return Readable.toWeb(fs.createReadStream(filePath));
    },
    get size() {
      try {
        return fs.statSync(filePath).size;
      } catch {
        return 0;
      }
    },
  };
}

function encodeWsFrame(data, opcode = 0x1) {
  const payload = typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data);
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.from([0x80 | opcode, len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

export function bunServe(opts) {
  const requestedPort = Number(opts.port ?? 3001);
  const hostname = opts.hostname || "127.0.0.1";

  const server = http.createServer(async (req, res) => {
    try {
      const addr = server.address();
      const boundPort = typeof addr === "object" && addr ? addr.port : requestedPort;
      const url = `http://${req.headers.host || `${hostname}:${boundPort}`}${req.url || "/"}`;
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(", ") : v);
      }
      let body;
      if (req.method !== "GET" && req.method !== "HEAD") {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        body = Buffer.concat(chunks);
      }
      const webReq = new Request(url, { method: req.method, headers, body });
      const webRes = await opts.fetch(webReq, bunServerObj);
      if (!webRes) {
        res.statusCode = 404;
        res.end("Not found");
        return;
      }
      res.statusCode = webRes.status;
      webRes.headers.forEach((value, key) => {
        res.setHeader(key, value);
      });
      if (isNullBodyStatus(webRes.status) || !webRes.body) {
        res.end();
        return;
      }
      const contentType = webRes.headers.get("content-type") || "";
      if (contentType.includes("text/event-stream")) {
        const reader = webRes.body.getReader();
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value) res.write(Buffer.from(value));
          }
        } finally {
          res.end();
        }
        return;
      }
      const buf = Buffer.from(await webRes.arrayBuffer());
      res.end(buf);
    } catch (err) {
      res.statusCode = 500;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ error: err?.message || "Internal error" }));
    }
  });

  const bunServerObj = {
    get port() {
      const addr = server.address();
      return typeof addr === "object" && addr ? addr.port : requestedPort;
    },
    hostname,
    upgrade(req, upgradeOpts = {}) {
      if (req && req._nodeUpgrade) {
        req._nodeUpgrade(upgradeOpts.data);
        return true;
      }
      return false;
    },
    stop() {
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };

  server.on("upgrade", (req, socket) => {
    const key = req.headers["sec-websocket-key"];
    if (!key || !opts.websocket) {
      socket.destroy();
      return;
    }
    const url = `http://${req.headers.host || `${hostname}:${bunServerObj.port}`}${req.url || "/"}`;
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(", ") : v);
    }
    const webReq = new Request(url, { method: "GET", headers });
    let upgradedData = undefined;
    let accepted = false;
    webReq._nodeUpgrade = (data) => {
      upgradedData = data;
      accepted = true;
    };
    Promise.resolve(opts.fetch(webReq, bunServerObj))
      .then(() => {
        if (!accepted) {
          socket.destroy();
          return;
        }
        const accept = createHash("sha1")
          .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
          .digest("base64");
        socket.write(
          "HTTP/1.1 101 Switching Protocols\r\n" +
            "Upgrade: websocket\r\n" +
            "Connection: Upgrade\r\n" +
            `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
        );
        const wsObj = {
          data: upgradedData,
          readyState: 1,
          send(msg) {
            if (!socket.destroyed) {
              socket.write(encodeWsFrame(msg, typeof msg === "string" ? 0x1 : 0x2));
            }
          },
          close() {
            wsObj.readyState = 3;
            try {
              socket.write(encodeWsFrame(Buffer.alloc(0), 0x8));
            } catch {}
            socket.end();
          },
        };
        opts.websocket.open?.(wsObj);
        let buf = Buffer.alloc(0);
        socket.on("data", (chunk) => {
          buf = Buffer.concat([buf, chunk]);
          while (buf.length >= 2) {
            const opcode = buf[0] & 0x0f;
            const masked = (buf[1] & 0x80) !== 0;
            let payloadLen = buf[1] & 0x7f;
            let offset = 2;
            if (payloadLen === 126) {
              if (buf.length < 4) return;
              payloadLen = buf.readUInt16BE(2);
              offset = 4;
            } else if (payloadLen === 127) {
              if (buf.length < 10) return;
              payloadLen = Number(buf.readBigUInt64BE(2));
              offset = 10;
            }
            const maskLen = masked ? 4 : 0;
            if (buf.length < offset + maskLen + payloadLen) return;
            const mask = masked ? buf.subarray(offset, offset + 4) : null;
            const payload = Buffer.from(
              buf.subarray(offset + maskLen, offset + maskLen + payloadLen),
            );
            if (mask) {
              for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
            }
            buf = buf.subarray(offset + maskLen + payloadLen);
            if (opcode === 0x8) {
              wsObj.readyState = 3;
              opts.websocket.close?.(wsObj, 1000, "");
              socket.end();
              return;
            } else if (opcode === 0x9) {
              socket.write(encodeWsFrame(payload, 0xa));
            } else if (opcode === 0x1) {
              opts.websocket.message?.(wsObj, payload.toString("utf8"));
            } else if (opcode === 0x2) {
              opts.websocket.message?.(wsObj, payload);
            }
          }
        });
        socket.on("close", () => {
          if (wsObj.readyState !== 3) {
            wsObj.readyState = 3;
            opts.websocket.close?.(wsObj, 1006, "");
          }
        });
      })
      .catch(() => socket.destroy());
  });

  server.listen(requestedPort, hostname);
  return bunServerObj;
}

export function installBunGlobalShim({ yamlParse = () => ({}), tomlParse = () => ({}) } = {}) {
  if (typeof globalThis.Bun !== "undefined") return globalThis.Bun;
  globalThis.Bun = {
    serve: bunServe,
    file: createBunFile,
    async write(target, data) {
      if (typeof target === "string") {
        if (data instanceof Response) {
          const buf = Buffer.from(await data.arrayBuffer());
          await fs.promises.writeFile(target, buf);
          return buf.length;
        }
        await fs.promises.writeFile(target, data);
        return typeof data === "string" ? Buffer.byteLength(data) : data.byteLength ?? 0;
      }
      return 0;
    },
    which(cmd) {
      const res = nodeSpawnSync("which", [cmd], { encoding: "utf8" });
      return res.status === 0 ? res.stdout.trim() || null : null;
    },
    spawnSync(cmd, opts = {}) {
      const [bin, ...args] = Array.isArray(cmd) ? cmd : [cmd];
      const res = nodeSpawnSync(bin, args, { cwd: opts.cwd, env: opts.env });
      return {
        exitCode: res.status ?? 1,
        stdout: res.stdout || Buffer.alloc(0),
        stderr: res.stderr || Buffer.alloc(0),
      };
    },
    spawn(cmd, opts = {}) {
      const [bin, ...args] = Array.isArray(cmd) ? cmd : [cmd];
      const child = nodeSpawn(bin, args, { cwd: opts.cwd, env: opts.env });
      return {
        stdout: child.stdout ? Readable.toWeb(child.stdout) : null,
        stderr: child.stderr ? Readable.toWeb(child.stderr) : null,
        exited: new Promise((resolve) => child.on("close", (code) => resolve(code ?? 0))),
        kill: () => child.kill(),
      };
    },
    SHA256: {
      hash(data, enc = "hex") {
        return createHash("sha256").update(data).digest(enc);
      },
    },
    semver: {
      order(a, b) {
        const pa = String(a).split(".").map(Number);
        const pb = String(b).split(".").map(Number);
        for (let i = 0; i < 3; i++) {
          if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0) ? 1 : -1;
        }
        return 0;
      },
    },
    TOML: { parse: tomlParse },
    YAML: { parse: yamlParse },
  };
  return globalThis.Bun;
}
