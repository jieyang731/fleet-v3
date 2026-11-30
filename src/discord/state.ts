import { mkdirSync, realpathSync } from "node:fs";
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
});

export interface DiscordBridgeState {
  readonly cursor: string | null;
  readonly inFlight: string | null;
  readonly sessionActive: boolean;
}

export class DiscordState {
  private started: string | null = null;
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
            in_flight TEXT
          );
          CREATE TABLE IF NOT EXISTS bridge_session (
            singleton INTEGER PRIMARY KEY CHECK (singleton = 1)
          );
        `);
        db.prepare("INSERT OR IGNORE INTO bridge_state VALUES (1, ?, NULL, NULL)").run(scope);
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
          "SELECT scope, cursor, in_flight AS inFlight FROM bridge_state WHERE singleton = 1",
        )
        .get(),
    );
    if (state.scope !== this.scope) throw new Error("Bridge state belongs to a different scope");
    if (state.inFlight !== null && state.inFlight !== state.cursor)
      throw new Error("Invalid bridge in-flight state");
    const sessionActive =
      this.db.prepare("SELECT singleton FROM bridge_session").get() !== undefined;
    return { cursor: state.cursor, inFlight: state.inFlight, sessionActive };
  }

  public beginSession(): void {
    const state = this.read();
    if (state.sessionActive || state.inFlight !== null)
      throw new Error("Bridge requires manual recovery");
    this.db.prepare("INSERT INTO bridge_session VALUES (1)").run();
    this.sessionStarted = true;
  }

  public finishSession(): void {
    if (!this.sessionStarted) throw new Error("Bridge session was not started by this owner");
    if (this.read().inFlight !== null) throw new Error("Bridge has an in-flight message");
    this.db.prepare("DELETE FROM bridge_session").run();
    this.sessionStarted = false;
  }

  public recoverSession(): void {
    if (this.sessionStarted) throw new Error("Cannot recover a running bridge session");
    if (!this.read().sessionActive) throw new Error("Bridge has no session to recover");
    this.db.prepare("DELETE FROM bridge_session").run();
  }

  public initialize(cursor: string): void {
    cursorSchema.parse(cursor);
    if (this.read().cursor !== null) throw new Error("Bridge cursor is already initialized");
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
    if (prompt) this.started = id;
  }

  public complete(id: string): void {
    if (this.started !== id)
      throw new Error("Bridge did not start this message in this ownership session");
    this.clearInFlight(id);
    this.started = null;
  }

  public recover(id: string): void {
    if (this.sessionStarted) throw new Error("Cannot recover a running bridge session");
    this.clearInFlight(id);
    this.started = null;
  }

  private clearInFlight(id: string): void {
    if (this.read().inFlight !== id) throw new Error("Bridge in-flight message does not match");
    this.db.prepare("UPDATE bridge_state SET in_flight = NULL WHERE singleton = 1").run();
  }

  public close(): void {
    try {
      this.db.close();
    } finally {
      this.lock.close();
    }
  }
}
