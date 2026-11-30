import { mkdirSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";

const cursorSchema = z
  .string()
  .regex(/^(?:0|[1-9]\d{0,19})$/u)
  .refine((id) => id.length < 20 || id <= "18446744073709551615");
const messageIdSchema = cursorSchema.refine((id) => id !== "0");
const stateSchema = z.object({
  scope: z.string(),
  cursor: cursorSchema.nullable(),
  inFlight: messageIdSchema.nullable(),
  sessionActive: z.union([z.literal(0), z.literal(1)]),
});

export interface DiscordBridgeState {
  readonly cursor: string | null;
  readonly inFlight: string | null;
  readonly sessionActive: boolean;
}

export class DiscordState {
  private sessionStarted = false;
  private readonly lock: DatabaseSync;
  private readonly db: DatabaseSync;
  private readonly scope: string;

  private constructor(lock: DatabaseSync, db: DatabaseSync, scope: string) {
    this.lock = lock;
    this.db = db;
    this.scope = scope;
  }

  public static open(directory: string, scope: string): DiscordState {
    if (scope.length === 0) throw new Error("Bridge scope is required");
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const path = realpathSync(directory);
    const stat = statSync(path);
    if (!stat.isDirectory() || stat.mode % 0o100 !== 0 || stat.uid !== process.getuid?.())
      throw new Error("Bridge state directory must be owner-only and owned by the current user");
    const lock = new DatabaseSync(join(path, "owner.sqlite"));
    try {
      lock.exec("PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE");
      const db = new DatabaseSync(join(path, "state.sqlite"));
      try {
        db.exec(`
          PRAGMA journal_mode = DELETE;
          PRAGMA synchronous = FULL;
          CREATE TABLE IF NOT EXISTS bridge_state (
            singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
            scope TEXT NOT NULL,
            cursor TEXT,
            in_flight TEXT,
            session_active INTEGER NOT NULL CHECK (session_active IN (0, 1))
          );
        `);
        db.prepare("INSERT OR IGNORE INTO bridge_state VALUES (1, ?, NULL, NULL, 0)").run(scope);
        const owner = new DiscordState(lock, db, scope);
        owner.read();
        return owner;
      } catch (error) {
        db.close();
        throw error;
      }
    } catch (error) {
      lock.close();
      throw error;
    }
  }

  public read(): DiscordBridgeState {
    const state = stateSchema.parse(
      this.db
        .prepare(
          "SELECT scope, cursor, in_flight AS inFlight, session_active AS sessionActive FROM bridge_state WHERE singleton = 1",
        )
        .get(),
    );
    if (state.scope !== this.scope) throw new Error("Bridge state belongs to a different scope");
    if (state.inFlight !== null && state.inFlight !== state.cursor)
      throw new Error("Invalid bridge in-flight state");
    return {
      cursor: state.cursor,
      inFlight: state.inFlight,
      sessionActive: state.sessionActive === 1,
    };
  }

  public beginSession(): void {
    const state = this.read();
    if (state.sessionActive || state.inFlight !== null)
      throw new Error("Bridge requires manual recovery");
    this.db.prepare("UPDATE bridge_state SET session_active = 1 WHERE singleton = 1").run();
    this.sessionStarted = true;
  }

  public finishSession(): void {
    if (!this.sessionStarted) throw new Error("Bridge session was not started by this owner");
    if (this.read().inFlight !== null) throw new Error("Bridge has an in-flight message");
    this.db.prepare("UPDATE bridge_state SET session_active = 0 WHERE singleton = 1").run();
    this.sessionStarted = false;
  }

  public initialize(cursor: string): void {
    cursorSchema.parse(cursor);
    const state = this.read();
    if (!this.sessionStarted && (state.sessionActive || state.inFlight !== null))
      throw new Error("Bridge requires manual recovery");
    if (state.cursor !== null) throw new Error("Bridge cursor is already initialized");
    this.db.prepare("UPDATE bridge_state SET cursor = ? WHERE singleton = 1").run(cursor);
  }

  public advance(id: string, prompt: boolean): void {
    if (!this.sessionStarted) throw new Error("Bridge session is not started");
    messageIdSchema.parse(id);
    const state = this.read();
    if (state.cursor === null) throw new Error("Bridge cursor is not initialized");
    if (state.inFlight !== null) throw new Error("Bridge requires manual recovery");
    if (BigInt(id) <= BigInt(state.cursor)) throw new Error("Bridge cursor must advance");
    this.db
      .prepare("UPDATE bridge_state SET cursor = ?, in_flight = ? WHERE singleton = 1")
      .run(id, prompt ? id : null);
  }

  public complete(id: string): void {
    if (!this.sessionStarted)
      throw new Error("Bridge did not start this message in this ownership session");
    const { inFlight } = this.read();
    if (inFlight === null || inFlight !== id)
      throw new Error("Bridge in-flight message does not match");
    this.db.prepare("UPDATE bridge_state SET in_flight = NULL WHERE singleton = 1").run();
  }

  public recover(id: string | null): void {
    if (this.sessionStarted) throw new Error("Cannot recover a running bridge session");
    const { inFlight, sessionActive } = this.read();
    if (!sessionActive && inFlight === null) throw new Error("Bridge has no session to recover");
    if (inFlight !== id) throw new Error("Bridge in-flight message does not match");
    this.db
      .prepare("UPDATE bridge_state SET in_flight = NULL, session_active = 0 WHERE singleton = 1")
      .run();
  }

  public close(): void {
    try {
      this.db.close();
    } finally {
      this.lock.close();
    }
  }
}
