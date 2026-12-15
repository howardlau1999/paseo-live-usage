/**
 * OpenCode v2 usage reader.
 *
 * OpenCode 2.x keeps its native session store in SQLite (WAL):
 *
 *   ~/.local/share/opencode/opencode.db
 *
 * The plugin reads three tables, all by the session id Paseo already has:
 *
 *   session_v2      one row per session with the provider's own aggregate
 *                   tokens_* counters, cost (USD) and time_updated.
 *   session_message append-only event log (seq): `user` rows open turns,
 *                   `assistant` rows are model steps. Assistant `data` carries
 *                   exact `time` {created, firstToken, streamed, completed} and
 *                   `tokens` {input, output, reasoning, cache: {read, write}}.
 *                   Note OpenCode stores thinking in `reasoning`, separate from
 *                   `output`; we normalise output to include reasoning, matching
 *                   dsh/pi/claude. Prefer (output + reasoning) / stream time,
 *                   falling back to request throughput for buffered replies.
 *   session_part    per-message content parts (`reasoning`, `tool`, …) with
 *                   their own `data.time`: reasoning created/completed gives the
 *                   thinking window, tool ran/completed gives real tool wall
 *                   clock (parallel batches unioned).
 *
 * Reads are incremental: initial load reads the session's messages + parts once,
 * then each poll rescans only the recent seq window and refetches parts for
 * assistant rows whose `time_updated` changed (OpenCode touches the row as its
 * parts update). node:sqlite is loaded lazily so a runtime without the builtin
 * degrades to the Paseo lastUsage fallback instead of failing the plugin.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import type { RateMetrics, UsageSnapshot } from "./collect.ts";

const MIN_SAMPLE_MS = 250;
/** Recent-message reseed window: in-flight rows update in place near the tail. */
const RECENT_SEQ_WINDOW = 30;

interface OpenCodeMessageRow {
  id: string;
  type: string;
  seq: number;
  timeCreated: number;
  timeUpdated: number;
  timeJson: string | null;
  tokensJson: string | null;
  cost: number | null;
}

interface OpenCodePartRow {
  messageId: string;
  ordinal: number;
  type: string;
  timeJson: string | null;
  timeCreated: number;
  timeUpdated: number;
}

interface SessionRow {
  tokensInput: number;
  tokensOutput: number;
  tokensReasoning: number;
  tokensCacheRead: number;
  tokensCacheWrite: number;
  cost: number;
  timeUpdated: number;
}

interface AssistantCall {
  id: string;
  seq: number;
  timeUpdated: number;
  signature: string;
  created: number | null;
  firstToken: number | null;
  streamed: number | null;
  completed: number | null;
  tokensPresent: boolean;
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number | null;
}

interface UserMessage {
  id: string;
  seq: number;
  created: number | null;
}

interface ReasoningPart {
  created: number | null;
  completed: number | null;
  updated: number;
}

interface ToolPart {
  ran: number | null;
  completed: number | null;
  updated: number;
}

interface MessageParts {
  reasoning: ReasoningPart[];
  tools: ToolPart[];
}

interface SessionState {
  initialised: boolean;
  maxSeq: number;
  latestUpdated: number;
  calls: Map<string, AssistantCall>;
  users: Map<string, UserMessage>;
  parts: Map<string, MessageParts>;
}

interface CallTiming {
  ttftMs: number | null;
  decodeMs: number | null;
  thinkMs: number | null;
}

interface Aggregate extends RateMetrics {
  output: number;
  ttftMs: number;
  decodeMs: number;
  samples: number;
  thinkMs: number | null;
  outMs: number | null;
  modelMs: number;
}

interface OpenStats extends Aggregate {
  turns: number;
  steps: number;
  ttftAvgMs: number | null;
}

interface DbHandle {
  db: DatabaseSync;
  session: StatementSync;
  allMessages: StatementSync;
  recentMessages: StatementSync;
  allParts: StatementSync;
  messageParts: StatementSync;
}

const dbHandles = new Map<string, DbHandle>();
const sessionStates = new Map<string, SessionState>();

function openSqlite(path: string): DatabaseSync | null {
  const mod = process.getBuiltinModule("node:sqlite") as
    | typeof import("node:sqlite")
    | undefined;
  if (!mod) return null;
  try {
    return new mod.DatabaseSync(path, { readOnly: true });
  } catch {
    return null;
  }
}

function dbHandle(path: string): DbHandle | null {
  const cached = dbHandles.get(path);
  if (cached) return cached;
  if (!existsSync(path)) return null;
  const db = openSqlite(path);
  if (!db) return null;
  try {
    const handle: DbHandle = {
      db,
      session: db.prepare(`
        SELECT tokens_input AS tokensInput,
               tokens_output AS tokensOutput,
               tokens_reasoning AS tokensReasoning,
               tokens_cache_read AS tokensCacheRead,
               tokens_cache_write AS tokensCacheWrite,
               cost AS cost,
               time_updated AS timeUpdated
        FROM session_v2
        WHERE id = ?1`),
      allMessages: db.prepare(`
        SELECT id, type, seq, time_created AS timeCreated, time_updated AS timeUpdated,
               json_extract(data, '$.time') AS timeJson,
               json_extract(data, '$.tokens') AS tokensJson,
               json_extract(data, '$.cost') AS cost
        FROM session_message
        WHERE session_id = ?1 AND type IN ('user', 'assistant')
        ORDER BY seq ASC`),
      recentMessages: db.prepare(`
        SELECT id, type, seq, time_created AS timeCreated, time_updated AS timeUpdated,
               json_extract(data, '$.time') AS timeJson,
               json_extract(data, '$.tokens') AS tokensJson,
               json_extract(data, '$.cost') AS cost
        FROM session_message
        WHERE session_id = ?1 AND seq >= ?2 AND type IN ('user', 'assistant')
        ORDER BY seq ASC`),
      allParts: db.prepare(`
        SELECT message_id AS messageId, ordinal, type,
               json_extract(data, '$.time') AS timeJson,
               time_created AS timeCreated, time_updated AS timeUpdated
        FROM session_part
        WHERE session_id = ?1 AND type IN ('reasoning', 'tool')
        ORDER BY message_id, ordinal`),
      messageParts: db.prepare(`
        SELECT message_id AS messageId, ordinal, type,
               json_extract(data, '$.time') AS timeJson,
               time_created AS timeCreated, time_updated AS timeUpdated
        FROM session_part
        WHERE session_id = ?1 AND message_id = ?2 AND type IN ('reasoning', 'tool')
        ORDER BY ordinal`),
    };
    dbHandles.set(path, handle);
    return handle;
  } catch {
    try {
      db.close();
    } catch {
      // ignore
    }
    return null;
  }
}

function parseObject(value: unknown): Record<string, unknown> | null {
  if (typeof value === "string") {
    if (value === "") return null;
    try {
      const parsed: unknown = JSON.parse(value);
      return parsed !== null && typeof parsed === "object"
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  }
  if (value !== null && typeof value === "object") return value as Record<string, unknown>;
  return null;
}

function asNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

function optionalNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function optionalTime(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

function percent(part: number, whole: number): number | null {
  return whole > 0 ? (part / whole) * 100 : null;
}

function hitRate(input: number, cacheRead: number, cacheWrite: number): number | null {
  return percent(cacheRead, input + cacheRead + cacheWrite);
}

/**
 * A buffered reply can deliver hundreds of tokens in a single short burst.
 * Apply the minimum per call: adding those bursts together still measures
 * delivery speed. Keep the matching tokens and duration in the same bucket.
 */
function callRate(calls: AssistantCall[]): RateMetrics {
  let streamOutput = 0;
  let streamMs = 0;
  let requestOutput = 0;
  let requestMs = 0;
  for (const call of calls) {
    const output = call.output + call.reasoning;
    if (output <= 0 || call.streamed === null) continue;
    if (call.firstToken !== null && call.streamed - call.firstToken >= MIN_SAMPLE_MS) {
      streamOutput += output;
      streamMs += call.streamed - call.firstToken;
    } else if (call.created !== null && call.streamed - call.created >= MIN_SAMPLE_MS) {
      // completed can include tool execution after the model stopped streaming.
      requestOutput += output;
      requestMs += call.streamed - call.created;
    }
  }
  if (streamMs > 0) return { tokensPerSecond: streamOutput / (streamMs / 1_000) };
  if (requestMs > 0) {
    return { tokensPerSecond: requestOutput / (requestMs / 1_000), rateIncludesWait: true };
  }
  return { tokensPerSecond: null };
}

/** Union length of half-open intervals (parallel tools share one wall clock). */
function unionMs(intervals: ReadonlyArray<[number, number]>): number {
  if (intervals.length === 0) return 0;
  const sorted = [...intervals].sort((a, b) => a[0] - b[0]);
  let total = 0;
  let [start, end] = sorted[0];
  for (let index = 1; index < sorted.length; index += 1) {
    const [nextStart, nextEnd] = sorted[index];
    if (nextStart > end) {
      total += end - start;
      start = nextStart;
      end = nextEnd;
    } else if (nextEnd > end) {
      end = nextEnd;
    }
  }
  return total + (end - start);
}

function applyMessageRow(state: SessionState, row: OpenCodeMessageRow): boolean {
  const updated = Number(row.timeUpdated) || 0;
  if (updated > state.latestUpdated) state.latestUpdated = updated;
  const seq = Number(row.seq) || 0;
  if (seq > state.maxSeq) state.maxSeq = seq;

  if (row.type === "user") {
    if (state.users.has(row.id)) return false;
    const time = parseObject(row.timeJson);
    state.users.set(row.id, {
      id: row.id,
      seq,
      created: optionalTime(time?.created) ?? optionalTime(Number(row.timeCreated)),
    });
    return false;
  }
  if (row.type !== "assistant") return false;

  const signature = `${updated}|${row.timeJson ?? ""}|${row.tokensJson ?? ""}|${row.cost ?? ""}`;
  const previous = state.calls.get(row.id);
  if (previous !== undefined && previous.signature === signature) return false;

  const time = parseObject(row.timeJson);
  const tokens = parseObject(row.tokensJson);
  const reasoning = asNumber(tokens?.reasoning);
  const cache = parseObject(tokens?.cache);
  state.calls.set(row.id, {
    id: row.id,
    seq,
    timeUpdated: updated,
    signature,
    created: optionalTime(time?.created) ?? optionalTime(Number(row.timeCreated)),
    firstToken: optionalTime(time?.firstToken),
    streamed: optionalTime(time?.streamed),
    completed: optionalTime(time?.completed),
    tokensPresent: tokens !== null,
    input: asNumber(tokens?.input),
    output: asNumber(tokens?.output),
    reasoning,
    cacheRead: asNumber(cache?.read),
    cacheWrite: asNumber(cache?.write),
    cost: optionalNumber(Number(row.cost)),
  });
  return true;
}

function parseParts(rows: OpenCodePartRow[], latestUpdatedRef: { value: number }): MessageParts {
  const result: MessageParts = { reasoning: [], tools: [] };
  for (const row of rows) {
    const updated = Number(row.timeUpdated) || 0;
    if (updated > latestUpdatedRef.value) latestUpdatedRef.value = updated;
    const time = parseObject(row.timeJson);
    const created = optionalTime(time?.created) ?? optionalTime(Number(row.timeCreated));
    if (row.type === "reasoning") {
      const completed =
        optionalTime(time?.completed) ??
        (updated > (Number(row.timeCreated) || 0) ? optionalTime(updated) : null);
      result.reasoning.push({ created, completed, updated });
    } else if (row.type === "tool") {
      const ran = optionalTime(time?.ran) ?? created;
      const completed = optionalTime(time?.completed);
      result.tools.push({ ran, completed, updated });
    }
  }
  return result;
}

function loadState(handle: DbHandle, dbPath: string, sessionId: string): SessionState {
  const key = `${dbPath}:${sessionId}`;
  const existing = sessionStates.get(key);
  if (existing?.initialised) {
    refreshState(handle, existing, sessionId);
    return existing;
  }

  const state: SessionState = {
    initialised: true,
    maxSeq: -1,
    latestUpdated: 0,
    calls: new Map(),
    users: new Map(),
    parts: new Map(),
  };
  const messages = handle.allMessages.all(sessionId) as unknown as OpenCodeMessageRow[];
  for (const row of messages) applyMessageRow(state, row);

  const latestRef = { value: state.latestUpdated };
  const partRows = handle.allParts.all(sessionId) as unknown as OpenCodePartRow[];
  const grouped = new Map<string, OpenCodePartRow[]>();
  for (const row of partRows) {
    const list = grouped.get(row.messageId);
    if (list) list.push(row);
    else grouped.set(row.messageId, [row]);
  }
  for (const [messageId, rows] of grouped) {
    state.parts.set(messageId, parseParts(rows, latestRef));
  }
  state.latestUpdated = latestRef.value;
  sessionStates.set(key, state);
  return state;
}

function refreshState(handle: DbHandle, state: SessionState, sessionId: string): void {
  const fromSeq = Math.max(0, state.maxSeq - RECENT_SEQ_WINDOW);
  const rows = handle.recentMessages.all(sessionId, fromSeq) as unknown as OpenCodeMessageRow[];
  const changedAssistantIds = new Set<string>();
  const recentAssistantIds: string[] = [];
  for (const row of rows) {
    if (row.type === "assistant") {
      if (applyMessageRow(state, row)) changedAssistantIds.add(row.id);
      recentAssistantIds.push(row.id);
    } else {
      applyMessageRow(state, row);
    }
  }
  // Parts can complete slightly after the tail row scan saw them (and without a
  // distinct message-row timestamp in the same millisecond); re-read the latest
  // few rows' parts every poll — a handful of indexed lookups.
  for (const id of recentAssistantIds.slice(-3)) changedAssistantIds.add(id);
  if (changedAssistantIds.size === 0) return;
  const latestRef = { value: state.latestUpdated };
  for (const messageId of changedAssistantIds) {
    const parts = handle.messageParts.all(sessionId, messageId) as unknown as OpenCodePartRow[];
    state.parts.set(messageId, parseParts(parts, latestRef));
  }
  state.latestUpdated = latestRef.value;
}

function callTiming(call: AssistantCall, parts: MessageParts | undefined): CallTiming {
  const base = call.firstToken ?? call.created;
  const ttftMs =
    call.firstToken !== null && call.created !== null
      ? Math.max(0, call.firstToken - call.created)
      : null;
  const decodeMs =
    call.streamed !== null && base !== null ? Math.max(0, call.streamed - base) : null;
  let thinkMs: number | null = null;
  if (parts && parts.reasoning.length > 0) {
    let total = 0;
    let measured = false;
    for (const part of parts.reasoning) {
      if (part.created !== null && part.completed !== null && part.completed >= part.created) {
        total += part.completed - part.created;
        measured = true;
      }
    }
    if (measured) thinkMs = total;
  }
  return { ttftMs, decodeMs, thinkMs };
}

function aggregate(calls: AssistantCall[], state: SessionState): Aggregate {
  let output = 0;
  let ttftMs = 0;
  let decodeMs = 0;
  let modelMs = 0;
  let samples = 0;
  let thinkMs = 0;
  let thinkSamples = 0;

  for (const call of calls) {
    const callOutput = call.output + call.reasoning;
    output += callOutput;
    const timing = callTiming(call, state.parts.get(call.id));
    if (timing.decodeMs === null) continue;
    // Without firstToken the window spans the entire request. It contributes
    // wall time, but neither a zero TTFT sample nor a measured decode span.
    modelMs += (timing.ttftMs ?? 0) + timing.decodeMs;
    if (timing.ttftMs === null) continue;
    samples += 1;
    decodeMs += timing.decodeMs;
    ttftMs += timing.ttftMs;
    if (timing.thinkMs !== null) {
      thinkMs += timing.thinkMs;
      thinkSamples += 1;
    }
  }
  const totalThinkMs = thinkSamples > 0 ? thinkMs : null;
  return {
    output,
    ttftMs,
    decodeMs,
    samples,
    ...callRate(calls),
    thinkMs: totalThinkMs,
    outMs: totalThinkMs === null ? null : Math.max(0, decodeMs - totalThinkMs),
    modelMs,
  };
}

function sessionSnapshot(
  state: SessionState,
  session: SessionRow | null,
  now: number,
): UsageSnapshot {
  const users = [...state.users.values()].sort((a, b) => a.seq - b.seq);
  const calls = [...state.calls.values()]
    .filter((call) => call.tokensPresent)
    .sort((a, b) => a.seq - b.seq);
  const lastCall = calls.length > 0 ? calls[calls.length - 1] : null;
  const lastUserSeq = users.length > 0 ? users[users.length - 1].seq : -1;

  const totalAgg = aggregate(calls, state);
  const toolIntervals: Array<[number, number]> = [];
  for (const parts of state.parts.values()) {
    for (const tool of parts.tools) {
      if (tool.ran !== null && tool.completed !== null && tool.completed >= tool.ran) {
        toolIntervals.push([tool.ran, tool.completed]);
      }
    }
  }
  const toolMs = unionMs(toolIntervals);

  let latest: NonNullable<NonNullable<UsageSnapshot["speed"]>["latest"]> | null = null;
  let lastStep = null as UsageSnapshot["last"];
  if (lastCall !== null) {
    const timing = callTiming(lastCall, state.parts.get(lastCall.id));
    const callOutput = lastCall.output + lastCall.reasoning;
    const rate = callRate([lastCall]);
    if (timing.decodeMs !== null) {
      latest = {
        ttftMs: timing.ttftMs,
        decodeMs: timing.decodeMs,
        output: callOutput,
        ...rate,
        at: lastCall.completed ?? lastCall.streamed ?? null,
        thinkMs: timing.thinkMs,
      };
    }
    const turn =
      users.filter((user) => user.seq < lastCall.seq).length || (users.length > 0 ? 1 : null);
    lastStep = {
      turn,
      step: calls.length,
      output: callOutput,
      reasoning: lastCall.reasoning,
      input: lastCall.input,
      cacheRead: lastCall.cacheRead,
      cacheWrite: lastCall.cacheWrite,
      stepMs:
        lastCall.completed !== null && lastCall.created !== null
          ? Math.max(0, lastCall.completed - lastCall.created)
          : null,
      ...rate,
      hitPct: hitRate(lastCall.input, lastCall.cacheRead, lastCall.cacheWrite),
      endedAt: lastCall.completed ?? lastCall.streamed ?? null,
    };
  }

  const speed: OpenStats = {
    ...totalAgg,
    turns: users.length,
    steps: calls.length,
    ttftAvgMs: totalAgg.samples > 0 ? totalAgg.ttftMs / totalAgg.samples : null,
  };

  const turnCalls =
    calls.length > 0 ? calls.filter((call) => call.seq > lastUserSeq) : [];
  let turnSpeed: UsageSnapshot["turnSpeed"] = null;
  if (turnCalls.length > 0) {
    const turnAgg = aggregate(turnCalls, state);
    turnSpeed = {
      ...turnAgg,
      turn: users.length > 0 ? users.length : null,
    };
  }

  let totals: UsageSnapshot["totals"] = null;
  if (session !== null) {
    const output = session.tokensOutput + session.tokensReasoning;
    if (
      session.tokensInput + session.tokensCacheRead + session.tokensCacheWrite + output >
      0
    ) {
      totals = {
        input: session.tokensInput,
        cacheRead: session.tokensCacheRead,
        cacheWrite: session.tokensCacheWrite,
        output,
        reasoning: session.tokensReasoning,
        // A session summary can outlive its message rows.
        ...(users.length || calls.length ? { turns: users.length, steps: calls.length } : {}),
        hitPct: hitRate(session.tokensInput, session.tokensCacheRead, session.tokensCacheWrite),
      };
    }
  }

  const latestUpdated = Math.max(state.latestUpdated, session?.timeUpdated ?? 0);

  // The newest assistant row is still streaming it has no tokens yet.
  let hasStreamingAssistant = false;
  for (const call of state.calls.values()) {
    if (!call.tokensPresent && call.completed === null) {
      hasStreamingAssistant = true;
      break;
    }
  }

  return {
    source: "opencode-db",
    sourceAgeMs: latestUpdated > 0 ? Math.max(0, now - latestUpdated) : 0,
    inFlight: hasStreamingAssistant,
    last: lastStep,
    totals,
    context: null,
    cost:
      session !== null && session.cost > 0
        ? { value: session.cost, currency: "USD" }
        : null,
    timing: null,
    turnSpeed,
    speed: {
      ...speed,
      toolMs,
      latest,
    },
  };
}

export function readOpencodeUsage(
  sessionId: string,
  home: string,
  now: number,
): UsageSnapshot | null {
  const dbPath = join(home, ".local/share/opencode/opencode.db");
  const handle = dbHandle(dbPath);
  if (!handle) return null;
  let session: SessionRow | null = null;
  try {
    const row = handle.session.get(sessionId) as unknown as SessionRow | undefined;
    if (!row) return null;
    session = {
      tokensInput: Number(row.tokensInput) || 0,
      tokensOutput: Number(row.tokensOutput) || 0,
      tokensReasoning: Number(row.tokensReasoning) || 0,
      tokensCacheRead: Number(row.tokensCacheRead) || 0,
      tokensCacheWrite: Number(row.tokensCacheWrite) || 0,
      cost: Number(row.cost) || 0,
      timeUpdated: Number(row.timeUpdated) || 0,
    };
  } catch {
    return null;
  }
  try {
    const state = loadState(handle, dbPath, sessionId);
    return sessionSnapshot(state, session, now);
  } catch {
    sessionStates.delete(`${dbPath}:${sessionId}`);
    return null;
  }
}
