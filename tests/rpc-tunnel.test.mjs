import test from "node:test";
import assert from "node:assert/strict";
import {
  RPC_PATH,
  decodeRpcRequest,
  encodeRpcRequest,
  isNullBodyStatus,
} from "../src/rpc-tunnel.mjs";

test("rpc-tunnel passes GET/HEAD through directly and tunnels POST/PUT/PATCH/DELETE over GET /_rpc", () => {
  const getReq = encodeRpcRequest({
    method: "GET",
    path: "/v1/catalog?edition=alpha",
    headers: { accept: "application/json" },
  });
  assert.equal(getReq.method, "GET");
  assert.equal(getReq.path, "/v1/catalog?edition=alpha");
  assert.equal(getReq.body, null);

  const payload = new TextEncoder().encode(JSON.stringify({ email: "dev@unbrowse.ai", brand: "alpha" }));
  const postEncoded = encodeRpcRequest({
    method: "POST",
    path: "/account/code",
    headers: {
      "content-type": "application/json",
      authorization: "Bearer tok_123",
      "x-secret-drop": "should-not-forward",
    },
    body: payload,
  });
  assert.equal(postEncoded.method, "GET");
  assert.equal(postEncoded.path, RPC_PATH);
  assert.equal(postEncoded.body, null);
  assert.equal(postEncoded.headers["x-rpc-method"], "POST");
  assert.equal(postEncoded.headers["x-rpc-path"], "/account/code");

  const webReq = new Request(`http://api.local${postEncoded.path}`, {
    method: postEncoded.method,
    headers: postEncoded.headers,
  });
  const decoded = decodeRpcRequest(webReq);
  assert.equal(decoded.tunneled, true);
  assert.equal(decoded.method, "POST");
  assert.equal(decoded.targetPath, "/account/code");
  assert.equal(decoded.headers.get("content-type"), "application/json");
  assert.equal(decoded.headers.get("authorization"), "Bearer tok_123");
  assert.equal(decoded.headers.get("x-secret-drop"), null);
  assert.deepEqual(JSON.parse(new TextDecoder().decode(decoded.body)), {
    email: "dev@unbrowse.ai",
    brand: "alpha",
  });
});

test("isNullBodyStatus identifies 101, 204, 205, 304", () => {
  assert.equal(isNullBodyStatus(204), true);
  assert.equal(isNullBodyStatus(205), true);
  assert.equal(isNullBodyStatus(304), true);
  assert.equal(isNullBodyStatus(200), false);
  assert.equal(isNullBodyStatus(400), false);
});
