/**
 * Synthetic OpenCode v2 SQLite store for tests: same tables/JSON shapes the
 * opencode-usage adapter reads.
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export interface OpencodeTokens {
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface OpencodeAssistantFields {
  id?: string;
  created: number;
  firstToken?: number;
  streamed?: number;
  completed?: number;
  tokens?: OpencodeTokens;
  cost?: number;
  timeUpdated?: number;
}

export interface OpencodePart {
  type: "reasoning" | "tool";
  created: number;
  completed?: number;
  ran?: number;
  timeUpdated?: number;
}

export class OpencodeSession {
  readonly home: string;
  readonly dbPath: string;
  readonly sessionId = "ses_test";
  readonly db: DatabaseSync;
  private seq = 0;
  private counter = 0;
  private readonly ordinals = new Map<string, number>();

  constructor() {
    this.home = mkdtempSync(join(tmpdir(), "paseo-opencode-"));
    const dir = join(this.home, ".local/share/opencode");
    mkdirSync(dir, { recursive: true });
    this.dbPath = join(dir, "opencode.db");
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec(`
      CREATE TABLE session_v2 (
        id TEXT PRIMARY KEY,
        parent_id TEXT,
        agent TEXT,
        tokens_input INTEGER NOT NULL DEFAULT 0,
        tokens_output INTEGER NOT NULL DEFAULT 0,
        tokens_reasoning INTEGER NOT NULL DEFAULT 0,
        tokens_cache_read INTEGER NOT NULL DEFAULT 0,
        tokens_cache_write INTEGER NOT NULL DEFAULT 0,
        cost REAL NOT NULL DEFAULT 0,
        time_updated INTEGER NOT NULL
      );
      CREATE TABLE session_message (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        type TEXT NOT NULL,
        seq INTEGER NOT NULL,
        time_created INTEGER NOT NULL,
        time_updated INTEGER NOT NULL,
        data TEXT NOT NULL
      );
      CREATE TABLE session_part (
        message_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        ordinal INTEGER NOT NULL,
        type TEXT NOT NULL,
        call_id TEXT,
        time_created INTEGER NOT NULL,
        time_updated INTEGER NOT NULL,
        data TEXT NOT NULL,
        PRIMARY KEY (message_id, ordinal)
      );
    `);
    this.db
      .prepare(
        `INSERT INTO session_v2 (id, time_updated) VALUES (?, ?)`,
      )
      .run(this.sessionId, 1);
  }

  addUser(created: number): string {
    const id = this.nextId("user");
    this.seq += 1;
    this.db
      .prepare(
        `INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data)
         VALUES (?, ?, 'user', ?, ?, ?, ?)`,
      )
      .run(
        id,
        this.sessionId,
        this.seq,
        created,
        created,
        JSON.stringify({ type: "user", time: { created } }),
      );
    return id;
  }

  addAssistant(fields: OpencodeAssistantFields): string {
    const id = fields.id ?? this.nextId("assistant");
    this.seq += 1;
    const updated = fields.timeUpdated ?? fields.completed ?? fields.streamed ?? fields.created;
    this.writeAssistant(id, this.seq, fields.created, updated, fields);
    return id;
  }

  updateAssistant(id: string, seq: number, fields: OpencodeAssistantFields): void {
    const updated = fields.timeUpdated ?? fields.completed ?? fields.streamed ?? fields.created;
    this.writeAssistant(id, seq, fields.created, updated, fields);
  }

  /** Returns the seq assigned when the assistant row was created. */
  assistantSeq(id: string): number {
    const row = this.db.prepare(`SELECT seq FROM session_message WHERE id = ?`).get(id) as
      | { seq: number }
      | undefined;
    if (!row) throw new Error(`missing assistant ${id}`);
    return Number(row.seq);
  }

  addPart(messageId: string, part: OpencodePart): void {
    const ordinal = this.ordinals.get(messageId) ?? 0;
    this.ordinals.set(messageId, ordinal + 1);
    const id = this.nextId("part");
    const time: Record<string, number> = { created: part.created };
    if (part.type === "reasoning") {
      if (part.completed !== undefined) time.completed = part.completed;
      this.db
        .prepare(
          `INSERT INTO session_part (message_id, session_id, ordinal, type, call_id, time_created, time_updated, data)
           VALUES (?, ?, ?, 'reasoning', NULL, ?, ?, ?)`,
        )
        .run(
          messageId,
          this.sessionId,
          ordinal,
          part.timeUpdated ?? part.completed ?? part.created,
          part.timeUpdated ?? part.completed ?? part.created,
          JSON.stringify({ type: "reasoning", text: "", time }),
        );
    } else {
      if (part.ran !== undefined) time.ran = part.ran;
      if (part.completed !== undefined) time.completed = part.completed;
      this.db
        .prepare(
          `INSERT INTO session_part (message_id, session_id, ordinal, type, call_id, time_created, time_updated, data)
           VALUES (?, ?, ?, 'tool', ?, ?, ?, ?)`,
        )
        .run(
          messageId,
          this.sessionId,
          ordinal,
          id,
          part.timeUpdated ?? part.completed ?? part.created,
          part.timeUpdated ?? part.completed ?? part.created,
          JSON.stringify({ type: "tool", id, name: "shell", time }),
        );
    }
  }

  setSession(totals: Partial<OpencodeTokens> & { cost?: number; timeUpdated: number }): void {
    this.db
      .prepare(
        `UPDATE session_v2
         SET tokens_input = ?, tokens_output = ?, tokens_reasoning = ?,
             tokens_cache_read = ?, tokens_cache_write = ?, cost = ?, time_updated = ?
         WHERE id = ?`,
      )
      .run(
        totals.input ?? 0,
        totals.output ?? 0,
        totals.reasoning ?? 0,
        totals.cacheRead ?? 0,
        totals.cacheWrite ?? 0,
        totals.cost ?? 0,
        totals.timeUpdated,
        this.sessionId,
      );
  }

  cleanup(): void {
    try {
      this.db.close();
    } catch {
      // ignore
    }
    rmSync(this.home, { recursive: true, force: true });
  }

  private nextId(prefix: string): string {
    this.counter += 1;
    return `msg_${prefix}_${this.counter}`;
  }

  private writeAssistant(
    id: string,
    seq: number,
    created: number,
    updated: number,
    fields: OpencodeAssistantFields,
  ): void {
    const time: Record<string, number> = { created };
    if (fields.firstToken !== undefined) time.firstToken = fields.firstToken;
    if (fields.streamed !== undefined) time.streamed = fields.streamed;
    if (fields.completed !== undefined) time.completed = fields.completed;
    const data: Record<string, unknown> = { type: "assistant", time };
    if (fields.tokens !== undefined) {
      data.tokens = {
        input: fields.tokens.input,
        output: fields.tokens.output,
        reasoning: fields.tokens.reasoning,
        cache: { read: fields.tokens.cacheRead, write: fields.tokens.cacheWrite },
      };
    }
    if (fields.cost !== undefined) data.cost = fields.cost;
    this.db
      .prepare(
        `INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data)
         VALUES (?, ?, 'assistant', ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           seq = excluded.seq,
           time_updated = excluded.time_updated,
           data = excluded.data`,
      )
      .run(id, this.sessionId, seq, created, updated, JSON.stringify(data));
  }
}

export function newOpencodeSession(): OpencodeSession {
  return new OpencodeSession();
}
