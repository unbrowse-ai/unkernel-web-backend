import test from "node:test";
import assert from "node:assert/strict";
import { Database, constants } from "../src/sqlite-shim.mjs";

test("sqlite-shim supports CRUD, named and positional params, values(), and transactions", () => {
  assert.equal(constants.SQLITE_OPEN_READONLY, 1);
  assert.equal(constants.SQLITE_OPEN_READWRITE, 2);
  assert.equal(constants.SQLITE_OPEN_CREATE, 4);

  const db = new Database(":memory:");
  db.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL, qty INTEGER NOT NULL)");

  const ins = db.prepare("INSERT INTO items (name, qty) VALUES (?, ?)");
  const r1 = ins.run("alpha", 3);
  assert.equal(r1.changes, 1);
  assert.equal(r1.lastInsertRowid, 1);

  db.query("INSERT INTO items (name, qty) VALUES ($name, $qty)").run({ name: "beta", qty: 5 });

  assert.deepEqual(db.query("SELECT name, qty FROM items WHERE name = ?").get("alpha"), {
    name: "alpha",
    qty: 3,
  });
  assert.equal(db.query("SELECT name FROM items WHERE name = ?").get("missing"), null);
  assert.equal(db.query("SELECT * FROM items").all().length, 2);
  assert.deepEqual(db.query("SELECT name, qty FROM items ORDER BY id").values(), [
    ["alpha", 3],
    ["beta", 5],
  ]);

  // Transaction commit
  const addBatch = db.transaction((rows) => {
    for (const [name, qty] of rows) ins.run(name, qty);
    return rows.length;
  });
  assert.equal(addBatch([["gamma", 7]]), 1);
  assert.equal(db.query("SELECT count(*) AS c FROM items").get().c, 3);

  // Transaction rollback on throw
  const badTx = db.transaction(() => {
    ins.run("ghost", 1);
    throw new Error("boom");
  });
  assert.throws(() => badTx(), /boom/);
  assert.equal(db.query("SELECT count(*) AS c FROM items").get().c, 3);

  db.close();
});
