/**
 * Drop-in `bun:sqlite` shim backed by Node 22/24's built-in `node:sqlite` (`DatabaseSync`).
 * Lets any Bun SQLite backend run unmodified inside browser `unkernel` (Node 24).
 */
import { DatabaseSync } from "node:sqlite";

export const constants = {
  SQLITE_OPEN_READONLY: 1,
  SQLITE_OPEN_READWRITE: 2,
  SQLITE_OPEN_CREATE: 4,
};

function normalizeParams(args) {
  if (args.length === 0) return [];
  if (
    args.length === 1 &&
    args[0] &&
    typeof args[0] === "object" &&
    !Array.isArray(args[0]) &&
    !(args[0] instanceof Uint8Array)
  ) {
    const obj = {};
    for (const [k, v] of Object.entries(args[0])) {
      obj[k.startsWith("$") || k.startsWith(":") || k.startsWith("@") ? k : `$${k}`] = v;
    }
    return [obj];
  }
  return args;
}

class StatementShim {
  constructor(stmt) {
    this._stmt = stmt;
  }
  get(...args) {
    const row = this._stmt.get(...normalizeParams(args));
    return row ? { ...row } : null;
  }
  all(...args) {
    return this._stmt.all(...normalizeParams(args)).map((r) => ({ ...r }));
  }
  run(...args) {
    const res = this._stmt.run(...normalizeParams(args));
    return {
      changes: Number(res.changes ?? 0),
      lastInsertRowid: Number(res.lastInsertRowid ?? 0),
    };
  }
  values(...args) {
    return this._stmt.all(...normalizeParams(args)).map((row) => Object.values(row));
  }
  finalize() {}
}

export class Database {
  constructor(filename = ":memory:", options = {}) {
    const readOnly = Boolean(options && typeof options === "object" && options.readonly);
    this._db = new DatabaseSync(filename === "" ? ":memory:" : filename, {
      readOnly,
      allowBareNamedParameters: true,
    });
  }
  exec(sql) {
    this._db.exec(sql);
    return this;
  }
  run(sql, ...args) {
    return this.prepare(sql).run(...args);
  }
  prepare(sql) {
    return new StatementShim(this._db.prepare(sql));
  }
  query(sql) {
    return this.prepare(sql);
  }
  transaction(fn) {
    return (...args) => {
      this._db.exec("BEGIN");
      try {
        const result = fn(...args);
        this._db.exec("COMMIT");
        return result;
      } catch (err) {
        try {
          this._db.exec("ROLLBACK");
        } catch {}
        throw err;
      }
    };
  }
  close() {
    this._db.close();
  }
}

export default Database;
