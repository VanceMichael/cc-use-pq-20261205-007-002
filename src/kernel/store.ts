import { DatabaseSync } from "node:sqlite";
import { newState } from "./state.js";
import type { State } from "./state.js";
import { blocked, digest } from "./validation.js";

export interface CommandResult {
  subject: string;
  value: unknown;
}
interface Context {
  actor: string;
  operation: string;
  key: string;
  body: unknown;
  at: number;
}

export class FestivalStore {
  private readonly db: DatabaseSync;
  constructor(filename: string) {
    this.db = new DatabaseSync(filename);
    try {
      this.db.exec("PRAGMA busy_timeout=2500; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL");
      this.db.exec(`CREATE TABLE IF NOT EXISTS snapshot (
        id INTEGER PRIMARY KEY CHECK(id=1),
        version INTEGER NOT NULL,
        json TEXT NOT NULL CHECK(json_valid(json))
      ) STRICT;
      CREATE TABLE IF NOT EXISTS actions (
        actor TEXT NOT NULL,
        operation TEXT NOT NULL,
        key TEXT NOT NULL,
        request_hash TEXT NOT NULL,
        response TEXT NOT NULL CHECK(json_valid(response)),
        PRIMARY KEY(actor,operation,key)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS activity (
        revision INTEGER PRIMARY KEY, actor TEXT NOT NULL, operation TEXT NOT NULL,
        subject TEXT NOT NULL, at INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS by_subject ON activity(subject,revision);
      `);
      this.db.prepare("INSERT OR IGNORE INTO snapshot VALUES (1,1,?)").run(JSON.stringify(newState()));
      if (this.db.prepare("SELECT version FROM snapshot WHERE id=1").get()?.version !== 1) {
        throw new Error("数据版本不兼容");
      }
    } catch (err) {
      this.db.close();
      throw err;
    }
  }

  read(): State {
    const snapshot = this.db.prepare("SELECT json FROM snapshot WHERE id=1").get();
    if (!snapshot) {
      throw new Error("缺少有效状态快照");
    }
    const state = JSON.parse(String(snapshot.json)) as State;
    state.relocations ??= [];
    return state;
  }

  write(context: Context, apply: (state: State) => CommandResult) {
    const requestHash = digest(context.body);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const cached = this.db.prepare("SELECT request_hash,response FROM actions WHERE actor=? AND operation=? AND key=?")
        .get(context.actor, context.operation, context.key);
      if (cached) {
        if (cached.request_hash !== requestHash) {
          blocked("key_reused", "相同办理凭据已绑定另一份请求");
        }
        this.db.exec("COMMIT");
        return { data: JSON.parse(String(cached.response)) as unknown, replay: true };
      }
      const state = this.read();
      const result = apply(state);
      state.revision++;
      this.db.prepare("UPDATE snapshot SET json=? WHERE id=1").run(JSON.stringify(state));
      this.db.prepare("INSERT INTO actions VALUES(?,?,?,?,?)")
        .run(context.actor, context.operation, context.key, requestHash, JSON.stringify(result.value));
      this.db.prepare("INSERT INTO activity VALUES(?,?,?,?,?)")
        .run(state.revision,context.actor,context.operation,result.subject,context.at);
      this.db.exec("COMMIT");
      return { data: result.value, replay: false };
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  activity(subject: string, after: number, count: number) {
    const rows = this.db.prepare(`SELECT revision, actor, operation, subject, at FROM activity
      WHERE subject=? AND revision>? ORDER BY revision LIMIT ?`)
      .all(subject,after,count+1);
    const records = rows.slice(0,count);
    return { records, next: rows.length > count ? records.at(-1)?.revision : null };
  }

  close(): void {
    this.db.close();
  }
}
