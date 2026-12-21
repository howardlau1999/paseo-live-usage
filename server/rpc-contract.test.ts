/**
 * The cross-process contract test.
 *
 * Every other test compares a hand-written literal against the reader, which can
 * never catch the schema drifting away from the writer. This one runs the real
 * path end to end:
 *
 *   real session store -> collectUsage -> toUsagePayload -> liveUsageGet.output.parseAsync
 *
 * so a field that stops satisfying the zod output schema (a missing `.nullable()`,
 * a NaN, a wrong `int`) fails here instead of silently blanking the panel.
 *
 *   node --test
 */
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { liveUsageGet, subagentUsageGet, type LiveUsageSupported } from "../shared/rpc.ts";
import { collectUsage } from "./collect.ts";
import { collectSubagents } from "./subagents.ts";
import { toUsagePayload } from "./payload.ts";
import { newSession, step, T0 } from "./dsh-fixture.ts";
import { newCodexSession } from "./codex-fixture.ts";
import { newDroidSession } from "./droid-fixture.ts";
import { grokLedger, newGrokSession } from "./grok-fixture.ts";
import { newOpencodeSession } from "./opencode-fixture.ts";
import { genBlob, newAgySession, step15PayloadBlob, stepMetaBlob } from "./antigravity-usage.test.ts";
import { pillLabel } from "../client/format.ts";

/** Real snapshot -> real payload -> real zod parse. */
async function roundTrip(
  home: string,
  provider: string,
  sessionId: string,
): Promise<LiveUsageSupported> {
  const snapshot = collectUsage("test-agent", {
    provider,
    sessionId,
    lastUsage: null,
    home,
  });
  assert.ok(snapshot, `collectUsage produced no snapshot for ${provider}`);
  const parsed = await liveUsageGet.output.parseAsync(toUsagePayload(snapshot, provider, sessionId));
  assert.equal(parsed.supported, true);
  return parsed as LiveUsageSupported;
}

test("真实 opencode SQLite 快照过真实 zod schema，解码速度与推理合并正确", async () => {
  const s = newOpencodeSession();
  try {
    s.addUser(1_800_000_000_000);
    const a1 = s.addAssistant({
      created: 1_800_000_000_100,
      firstToken: 1_800_000_000_600,
      streamed: 1_800_000_002_600,
      completed: 1_800_000_002_700,
      tokens: { input: 1_000, output: 100, reasoning: 50, cacheRead: 9_000, cacheWrite: 0 },
    });
    s.addPart(a1, { type: "reasoning", created: 1_800_000_000_600, completed: 1_800_000_001_600 });
    s.setSession({
      input: 1_000,
      output: 100,
      reasoning: 50,
      cacheRead: 9_000,
      cacheWrite: 0,
      timeUpdated: 1_800_000_002_800,
    });

    const parsed = await roundTrip(s.home, "opencode", s.sessionId);
    assert.equal(parsed.source, "opencode-db");
    assert.equal(parsed.speed?.turns, 1);
    assert.equal(parsed.speed?.steps, 1);
    assert.equal(parsed.speed?.output, 150);
    assert.equal(parsed.speed?.decodeMs, 2_000);
    assert.equal(parsed.speed?.tokensPerSecond, 75);
    assert.equal(parsed.speed?.thinkMs, 1_000);
    assert.equal(parsed.speed?.outMs, 1_000);
    assert.equal(parsed.totals?.output, 150);
    assert.equal(parsed.totals?.reasoning, 50);
    assert.equal(pillLabel(parsed), "1 轮 1 步 · 75.0 t/s · 10k tok · 命中 90%");
  } finally {
    s.cleanup();
  }
});

test("OpenCode 短响应按请求耗时显示含等待的速度，不把多次短响应合成解码样本", async () => {
  const s = newOpencodeSession();
  try {
    s.addUser(T0);
    const tokens = { input: 100, output: 150, reasoning: 50, cacheRead: 0, cacheWrite: 0 };
    s.addAssistant({
      created: T0, firstToken: T0 + 9_870, streamed: T0 + 10_000,
      completed: T0 + 15_000, tokens,
    });
    const first = await roundTrip(s.home, "opencode", s.sessionId);
    assert.equal(first.last?.tokensPerSecond, 20);
    assert.equal(first.last?.rateIncludesWait, true);
    assert.equal(first.speed?.latest?.rateIncludesWait, true);
    assert.equal(pillLabel(first), "1 轮 1 步 · 20.0 t/s（含等待） · 300 tok · 命中 0.0%");

    s.addAssistant({
      created: T0 + 15_000, firstToken: T0 + 34_850, streamed: T0 + 35_000,
      completed: T0 + 42_000, tokens: { ...tokens, output: 650 },
    });
    const both = await roundTrip(s.home, "opencode", s.sessionId);
    assert.equal(both.speed?.decodeMs, 280);
    assert.equal(both.speed?.tokensPerSecond, 30);
    assert.equal(both.speed?.rateIncludesWait, true);
    assert.equal(both.turnSpeed?.tokensPerSecond, 30);
    assert.equal(both.turnSpeed?.rateIncludesWait, true);
    assert.equal(both.speed?.latest?.tokensPerSecond, 35);

    s.addAssistant({
      created: T0 + 42_000, firstToken: T0 + 43_000, streamed: T0 + 45_000,
      completed: T0 + 46_000, tokens,
    });
    const mixed = await roundTrip(s.home, "opencode", s.sessionId);
    assert.equal(mixed.speed?.output, 1_100);
    assert.equal(mixed.speed?.tokensPerSecond, 100);
    assert.equal(mixed.turnSpeed?.tokensPerSecond, 100);
    assert.equal(mixed.turnSpeed?.rateIncludesWait, undefined);
    assert.doesNotMatch(pillLabel(mixed), /含等待/);
  } finally {
    s.cleanup();
  }
});

test("OpenCode 仅有用量汇总或缺少流结束时间时不推算速度", async () => {
  const s = newOpencodeSession();
  try {
    const tokens = { input: 416, output: 150, reasoning: 50, cacheRead: 0, cacheWrite: 0 };
    s.setSession({ ...tokens, timeUpdated: T0 });
    const summary = await roundTrip(s.home, "opencode", s.sessionId);
    assert.equal(summary.speed?.samples, 0);
    assert.equal(summary.speed?.tokensPerSecond, null);
    assert.equal(pillLabel(summary), "616 tok · 命中 0.0%");

    s.addUser(T0);
    s.addAssistant({ created: T0, completed: T0 + 15_000, tokens });
    const untimed = await roundTrip(s.home, "opencode", s.sessionId);
    assert.equal(untimed.last?.tokensPerSecond, null);
    assert.doesNotMatch(pillLabel(untimed), /t\/s/);

    s.addAssistant({ created: T0 + 15_000, streamed: T0 + 19_000, completed: T0 + 20_000, tokens });
    const noFirstToken = await roundTrip(s.home, "opencode", s.sessionId);
    assert.equal(noFirstToken.speed?.tokensPerSecond, 50);
    assert.equal(noFirstToken.speed?.rateIncludesWait, true);
    assert.equal(noFirstToken.speed?.ttftAvgMs, null);
    assert.equal(noFirstToken.speed?.latest?.ttftMs, null);
    assert.equal(noFirstToken.speed?.modelMs, 4_000);
    assert.match(pillLabel(noFirstToken), /50\.0 t\/s（含等待）/);

    s.addAssistant({
      created: T0 + 20_000, firstToken: T0 + 21_000, streamed: T0 + 23_000,
      completed: T0 + 24_000, tokens,
    });
    const mixed = await roundTrip(s.home, "opencode", s.sessionId);
    assert.equal(mixed.speed?.ttftAvgMs, 1_000);
    assert.equal(mixed.speed?.modelMs, 7_000);
    assert.equal(mixed.speed?.tokensPerSecond, 100);
  } finally {
    s.cleanup();
  }
});

test("真实 dsh 快照过真实 zod schema，且耗时拆分闭合", async () => {
  const s = newSession();
  try {
    writeFileSync(
      s.path,
      s.frame([
        s.event("turn/start", T0, { turn: 1 }),
        ...step(s, {
          turn: 1,
          step: 1,
          output: 100,
          startAt: T0,
          firstChunkAt: T0 + 1_000,
          endAt: T0 + 3_000,
          thinkMs: 500,
        }),
        s.event("turn/end", T0 + 3_000, { turn: 1 }),
      ]),
    );

    const parsed = await roundTrip(s.home, "dsh", s.sessionId);
    assert.equal(parsed.source, "dsh-log");
    assert.equal(parsed.speed?.output, 100);
    assert.equal(parsed.speed?.ttftMs, 1_000);
    assert.equal(parsed.speed?.decodeMs, 2_000);
    assert.equal(parsed.speed?.samples, 1);
    assert.equal(parsed.speed?.tokensPerSecond, 50);
    assert.equal(parsed.speed?.thinkMs, 500);
    assert.equal(parsed.speed?.outMs, 1_500);
    assert.equal(
      (parsed.speed?.thinkMs ?? 0) + (parsed.speed?.outMs ?? 0),
      parsed.speed?.decodeMs,
      "思考 + 输出 must equal 生成",
    );
    assert.equal(parsed.turnSpeed?.turn, 1);
    assert.equal(parsed.turnSpeed?.tokensPerSecond, 50);
  } finally {
    s.cleanup();
  }
});

test("没有思考记录时 thinkMs/outMs 过 schema 后仍是 null，不是 0 也不是被 strip", async () => {
  const s = newSession();
  try {
    writeFileSync(
      s.path,
      s.frame([
        s.event("turn/start", T0, { turn: 1 }),
        ...step(s, {
          turn: 1,
          step: 1,
          output: 40,
          startAt: T0,
          firstChunkAt: T0,
          endAt: T0 + 1_000,
          thinking: false,
        }),
        s.event("turn/end", T0 + 1_000, { turn: 1 }),
      ]),
    );

    const parsed = await roundTrip(s.home, "dsh", s.sessionId);
    assert.ok(parsed.speed);
    assert.equal(parsed.speed.decodeMs, 1_000);
    assert.equal(parsed.speed.thinkMs, null);
    assert.equal(parsed.speed.outMs, null);
    // The key must survive as null, so the client can tell "unknown" from "0".
    assert.ok("thinkMs" in parsed.speed);
    assert.ok("outMs" in parsed.speed);
  } finally {
    s.cleanup();
  }
});

test("没有逐 token 计时的 provider：speed/turnSpeed 过 schema 后是 undefined", async () => {
  const home = mkdtempSync(join(tmpdir(), "live-usage-claude-"));
  const sessionId = "22222222-3333-4444-5555-666666666666";
  try {
    const dir = join(home, ".claude", "projects", "--test--");
    mkdirSync(dir, { recursive: true });
    const lines = [
      {
        type: "user",
        timestamp: "2026-10-01T00:00:00.000Z",
        message: { role: "user", content: [{ type: "text", text: "hi" }] },
      },
      {
        type: "assistant",
        timestamp: "2026-10-01T00:00:05.000Z",
        message: {
          id: "msg-1",
          role: "assistant",
          usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 90 },
          content: [{ type: "text", text: "ok" }],
        },
      },
      // Claude Code appends session-cumulative cost rows carrying the real USD
      // cost; that is the only cost source this plugin will report.
      {
        type: "cost-state",
        sessionId,
        totalCostUSD: 0.22049159999999998,
        totalAPIDuration: 27_726,
        totalToolDuration: 0,
        modelUsage: { "claude-opus-5-5": { outputTokens: 1_171, thinkingTokens: 367 } },
      },
    ];
    writeFileSync(
      join(dir, `${sessionId}.jsonl`),
      `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`,
    );

    const parsed = await roundTrip(home, "claude", sessionId);
    assert.equal(parsed.source, "claude-session");
    assert.equal(parsed.totals?.output, 5);
    assert.equal(parsed.totals?.turns, 1);
    assert.equal(parsed.totals?.steps, 1);
    assert.match(pillLabel(parsed), /^1 轮 1 步 · 1\.0 t\/s/);
    // `undefined` is what tells the client "this store has no per-token timing",
    // so it must not be coalesced to null anywhere along the way.
    assert.equal(parsed.speed, undefined);
    assert.equal(parsed.turnSpeed, undefined);
    assert.deepEqual(parsed.cost, { value: 0.22049159999999998, currency: "USD" });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("Claude 轮次按用户提问去重，多段回复与工具回执不会重复计步", async () => {
  const home = mkdtempSync(join(tmpdir(), "live-usage-claude-turns-"));
  const sessionId = "test-claude-turns";
  try {
    const dir = join(home, ".claude", "projects", "--test--");
    mkdirSync(dir, { recursive: true });
    const path = join(dir, `${sessionId}.jsonl`);
    const user = { type: "user", promptId: "p1", message: { content: "hello" } };
    const reply = (id: string, type: string) => ({
      type: "assistant",
      message: { id, usage: { input_tokens: 10, output_tokens: 50 }, content: [{ type }] },
    });
    const append = (rows: unknown[]) => appendFileSync(path, rows.map(row => JSON.stringify(row) + "\n").join(""));
    append([user]);
    const pending = await roundTrip(home, "claude", sessionId);
    assert.equal(pillLabel(pending), "1 轮 0 步");
    append([
      { ...user, uuid: "copy" },
      reply("m1", "thinking"),
      reply("m1", "tool_use"),
      { type: "user", message: { content: [{ type: "tool_result" }] } },
      { ...user, promptId: "meta", isMeta: true },
      { ...user, promptId: "summary", isCompactSummary: true },
      { ...user, promptId: "harness", rowSource: "harness" },
      { ...user, promptId: "notification", turnOrigin: "task_notification" },
      { ...user, promptId: "background", origin: { kind: "task-notification" } },
      { ...reply("error", "text"), isApiErrorMessage: true },
      reply("m2", "text"),
      { ...user, promptId: "p2" },
      reply("m3", "text"),
    ]);
    const parsed = await roundTrip(home, "claude", sessionId);
    assert.equal(parsed.totals?.turns, 2);
    assert.equal(parsed.totals?.steps, 3);
    assert.equal(parsed.totals?.output, 150);
    assert.match(pillLabel(parsed), /^2 轮 3 步 · 180 tok/);
    assert.deepEqual((await roundTrip(home, "claude", sessionId)).totals, parsed.totals);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("codex 工具调用参数生成窗口计入输出解码窗口，TPS 不再被抬高", async () => {
  const s = newCodexSession();
  try {
    s.taskStarted("turn-1", T0);
    s.item("turn-1", "AgentMessage", T0 + 1_000, T0 + 2_000);
    // Tool-call argument streaming has no item_completed window; newer rollouts
    // stamp it on the response_item line via create_time → line timestamp.
    s.push("response_item", T0 + 6_000, {
      type: "custom_tool_call",
      call_id: "call-1",
      name: "exec",
      input: "x",
      internal_chat_message_metadata_passthrough: {
        turn_id: "turn-1",
        create_time: (T0 + 2_000) / 1_000,
      },
    });
    s.item("turn-1", "CommandExecution", T0 + 6_100, T0 + 6_500);
    s.tokenCount(T0 + 6_600, { output: 300, reasoning: 0 });
    s.taskComplete("turn-1", T0 + 7_000, {
      startedAtSec: T0 / 1_000,
      completedAtSec: (T0 + 7_000) / 1_000,
      durationMs: 7_000,
      ttftMs: 1_000,
    });
    s.write();

    const parsed = await roundTrip(s.home, "codex", s.sessionId);
    assert.equal(parsed.source, "codex-session");
    assert.equal(parsed.turnSpeed?.output, 300);
    assert.equal(parsed.turnSpeed?.thinkMs, null);
    assert.equal(parsed.turnSpeed?.outMs, null);
    assert.equal(parsed.turnSpeed?.decodeMs, 5_000);
    assert.equal(parsed.turnSpeed?.tokensPerSecond, 60);
  } finally {
    s.cleanup();
  }
});

test("codex 压缩单独计时，排除压缩响应，整秒的结束时间不截短生成窗口", async () => {
  const s = newCodexSession();
  try {
    const start = T0 + 400;
    const record = (at: number, id: string, output: number) =>
      s.push("token_usage_record", at, {
        turn_id: "turn", response_id: id, usage: { output_tokens: output },
      });
    s.taskStarted("turn", start);
    s.item("turn", "AgentMessage", start + 1_000, start + 2_000);
    record(start + 2_000, "r1", 50);
    s.tokenCount(start + 2_000, { output: 50 });
    record(start + 32_000, "summary", 1_000);
    s.push("compacted", start + 32_000, { compaction_response_id: "summary" });
    s.item("turn", "ContextCompaction", start + 2_000, start + 32_000);
    s.item("turn", "AgentMessage", start + 34_000, start + 35_250);
    record(start + 35_250, "r2", 75);
    s.tokenCount(start + 35_250, { output: 125 });
    s.taskComplete("turn", start + 35_250, {
      startedAtSec: T0 / 1_000,
      completedAtSec: T0 / 1_000 + 35,
      durationMs: 35_250,
      ttftMs: 1_000,
    });
    s.write();

    const usage = await roundTrip(s.home, "codex", s.sessionId);
    assert.equal(usage.speed?.samples, 2);
    assert.equal(usage.speed?.compactionMs, 30_000);
    assert.equal(usage.speed?.ttftAvgMs, 1_500);
    assert.equal(usage.speed?.decodeMs, 2_250);
    assert.equal(usage.speed?.modelMs, 5_250);
    assert.deepEqual(usage.timing, { totalMs: 35_250, toolMs: 0, otherMs: 30_000, requestMs: 5_250 });
  } finally {
    s.cleanup();
  }
});

test("真实 droid 快照过真实 zod schema：token 与相位分文件合并", async () => {
  const s = newDroidSession();
  try {
    s.prompt(T0);
    s.toolCall(T0 + 2_000);
    s.toolResult(T0 + 5_000);
    s.assistant(T0 + 8_000);
    s.turnOutcome(T0 + 8_100);
    s.settings({
      lastCallTokenUsage: { inputTokens: 1_000, cacheReadTokens: 9_000, outputTokens: 400 },
      inclusiveTokenUsage: { inputTokens: 10_000, cacheReadTokens: 90_000, outputTokens: 4_000 },
    });
    s.write();

    const parsed = await roundTrip(s.home, "droid-magpie", s.sessionId);
    assert.equal(parsed.source, "droid-session");
    assert.equal(parsed.last?.output, 400);
    assert.equal(parsed.last?.stepMs, 3_000);
    assert.equal(parsed.totals?.output, 4_000);
    assert.equal(parsed.timing?.requestMs, 5_000);
    assert.equal(parsed.timing?.toolMs, 3_000);
    // No per-token timing and no currency cost: undefined/null must survive.
    assert.equal(parsed.speed, undefined);
    assert.equal(parsed.turnSpeed, undefined);
    assert.equal(parsed.cost, null);
  } finally {
    s.cleanup();
  }
});

test("没有成本字段的会话不给花费，也不拿价目表算一个", async () => {
  const s = newSession();
  try {
    writeFileSync(
      s.path,
      s.frame([
        s.event("turn/start", T0, { turn: 1 }),
        ...step(s, {
          turn: 1,
          step: 1,
          output: 100,
          startAt: T0,
          firstChunkAt: T0,
          endAt: T0 + 1_000,
        }),
        s.event("turn/end", T0 + 1_000, { turn: 1 }),
      ]),
    );

    const parsed = await roundTrip(s.home, "dsh", s.sessionId);
    assert.equal(parsed.source, "dsh-log");
    assert.ok(parsed.totals);
    // dsh's log has no cost field. The panel shows nothing rather than a number
    // derived from a price table, so this must stay null.
    assert.equal(parsed.cost, null);
  } finally {
    s.cleanup();
  }
});

test("pi 老版本样本没有 thinkMs：面板拿到的是 null，不是 0 秒思考", async () => {
  const home = mkdtempSync(join(tmpdir(), "live-usage-pi-"));
  const sessionId = "33333333-4444-5555-6666-777777777777";
  try {
    // A real pi session file plus a statusline sample written by an older
    // extension version, which had no `thinkMs` field at all.
    const sessions = join(home, ".pi", "agent", "sessions", "--test--");
    mkdirSync(sessions, { recursive: true });
    writeFileSync(
      join(sessions, `1_${sessionId}.jsonl`),
      `${JSON.stringify({ type: "session", id: sessionId })}\n`,
    );
    writeFileSync(
      join(home, ".pi", "agent", "statusline-samples.jsonl"),
      `${JSON.stringify({ session: sessionId, ttftMs: 1_000, decodeMs: 2_000, out: 100 })}\n`,
    );

    const parsed = await roundTrip(home, "pi", sessionId);
    assert.equal(parsed.source, "pi-session");
    assert.equal(parsed.speed?.output, 100);
    assert.equal(parsed.speed?.decodeMs, 2_000);
    // Unknown thinking must survive the schema as null (the panel then shows the
    // whole 生成 window), never as a fabricated 0.
    assert.equal(parsed.speed?.thinkMs, null);
    assert.equal(parsed.speed?.outMs, null);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("codex 的相位拆分过真实 schema 后仍然闭合，且 null 不被 strip", async () => {
  const s = newCodexSession();
  try {
    s.taskStarted("turn-1", T0);
    s.item("turn-1", "Reasoning", T0 + 1_000, T0 + 4_000);
    s.item("turn-1", "AgentMessage", T0 + 4_000, T0 + 6_000);
    s.item("turn-1", "CommandExecution", T0 + 6_000, T0 + 7_000);
    s.tokenCount(T0 + 6_000, { output: 100, reasoning: 40 });
    s.taskComplete("turn-1", T0 + 8_000, {
      startedAtSec: T0 / 1_000,
      completedAtSec: (T0 + 8_000) / 1_000,
      durationMs: 8_000,
      ttftMs: 5_000,
    });
    s.write();

    const parsed = await roundTrip(s.home, "codex", s.sessionId);
    assert.equal(parsed.source, "codex-session");
    assert.equal(parsed.speed?.thinkMs, 3_000);
    assert.equal(parsed.speed?.outMs, 2_000);
    assert.equal(
      (parsed.speed?.thinkMs ?? 0) + (parsed.speed?.outMs ?? 0),
      parsed.speed?.decodeMs,
      "思考 + 输出 must equal 生成",
    );
    assert.equal(parsed.turnSpeed?.tokensPerSecond, 20);
    // The fallback row must not claim unattributed time once the tool windows
    // are known.
    assert.equal(parsed.timing?.otherMs, 0);
    assert.equal(parsed.timing?.toolMs, 1_000);
  } finally {
    s.cleanup();
  }
});

test("codex 旧格式没有 Reasoning 记录：thinkMs/outMs 过 schema 后是 null", async () => {
  const s = newCodexSession();
  try {
    s.taskStarted("turn-1", T0);
    s.legacyItem("turn-1", "CommandExecution", T0 + 3_000, 1_500);
    s.item("turn-1", "AgentMessage", T0 + 3_000, T0 + 4_000);
    s.tokenCount(T0 + 3_000, { output: 20 });
    s.taskComplete("turn-1", T0 + 5_000, {
      startedAtSec: T0 / 1_000,
      completedAtSec: (T0 + 5_000) / 1_000,
      durationMs: 5_000,
      ttftMs: 1_000,
    });
    s.write();

    const parsed = await roundTrip(s.home, "codex", s.sessionId);
    assert.ok(parsed.speed);
    assert.equal(parsed.speed.thinkMs, null);
    assert.equal(parsed.speed.outMs, null);
    // null must survive, so the client can tell "unknown" from "0".
    assert.ok("thinkMs" in parsed.speed);
    assert.ok("outMs" in parsed.speed);
    assert.equal(parsed.speed.toolMs, 1_500);
  } finally {
    s.cleanup();
  }
});

test("grok 的相位拆分、命中率与真实花费过真实 schema", async () => {
  const s = newGrokSession();
  try {
    s.turnStarted(0, T0);
    s.loopStarted(T0 + 100);
    s.phase("waiting_for_model", T0 + 100);
    s.phase("streaming_reasoning", T0 + 1_000);
    s.phase("streaming_text", T0 + 4_000);
    s.phase("tool_execution", T0 + 5_000);
    s.phase("streaming_text", T0 + 7_000);
    s.turnEnded(T0 + 8_000);
    s.writeUsage(
      grokLedger(
        [{ turnNumber: 1, endedAt: T0 + 8_000, promptTokens: 10_000, cacheRead: 9_000, output: 500, reasoning: 200, calls: 2 }],
        2_500_000_000,
      ),
    );
    s.writeEvents();

    const parsed = await roundTrip(s.home, "grok", s.sessionId);
    assert.equal(parsed.source, "grok-session");
    assert.equal(parsed.speed?.thinkMs, 3_000);
    assert.equal(parsed.speed?.outMs, 2_000);
    assert.equal(
      (parsed.speed?.thinkMs ?? 0) + (parsed.speed?.outMs ?? 0),
      parsed.speed?.decodeMs,
      "思考 + 输出 must equal 生成",
    );
    assert.equal(parsed.turnSpeed?.tokensPerSecond, 100);
    // The ledger's own numbers survive: hit rate and USD ticks.
    assert.equal(parsed.totals?.hitPct, 90);
    assert.deepEqual(parsed.cost, { value: 0.25, currency: "USD" });
    assert.equal(parsed.timing?.otherMs, 0);
  } finally {
    s.cleanup();
  }
});

test("antigravity 的胶囊同时显示流式和含等待速度，两者均排除工具执行时间", async () => {
  const s = newAgySession();
  try {
    s.addStep(14, 3);
    const s15 = s.addStep(
      15,
      3,
      stepMetaBlob({
        createdAt: T0,
        viewableAt: T0 + 3_200,
        finishedGeneratingAt: T0 + 5_200,
        completedAt: T0 + 5_210,
        executionId: "exec-1",
      }),
      step15PayloadBlob(4_000),
    );
    const s132 = s.addStep(
      132,
      3,
      stepMetaBlob({
        createdAt: T0 + 5_100,
        finishedGeneratingAt: T0 + 5_200,
        startedAt: T0 + 5_250,
        completedAt: T0 + 6_250,
        executionId: "exec-1",
        hasToolCall: true,
      }),
    );
    s.addGen(
      genBlob({
        input: 5_000,
        cached: 45_000,
        output: 300,
        thoughts: 120,
        responseOutput: 180,
        ttftMs: 3_200,
        decodeMs: 2_000,
        stepIndices: [s15, s132],
        executionId: "exec-1",
        ctx: 1_000_000,
      }),
    );

    const parsed = await roundTrip(s.home, "antigravity", s.conversationId);
    assert.equal(parsed.source, "agy-db");
    assert.equal(parsed.speed?.ttftMs, 3_200);
    assert.equal(parsed.speed?.decodeMs, 2_000);
    assert.equal(parsed.speed?.thinkMs, 800);
    assert.equal(parsed.speed?.outMs, 1_200);
    assert.equal(
      (parsed.speed?.thinkMs ?? 0) + (parsed.speed?.outMs ?? 0),
      parsed.speed?.decodeMs,
      "思考 + 输出 must equal 生成",
    );
    assert.equal(parsed.speed?.toolMs, 1_000);
    assert.equal(parsed.speed?.tokensPerSecond, 150);
    assert.equal(parsed.speed?.requestTokensPerSecond, 300 / 5.2);
    assert.equal(parsed.speed?.latest?.ttftMs, 3_200);
    assert.equal(parsed.totals?.hitPct, 90);
    assert.equal(pillLabel(parsed), "1 轮 1 步 · 流式 150 t/s · 含等待 57.7 t/s · 50k tok · 命中 90% · 5% ctx");
  } finally {
    s.cleanup();
  }
});

test("agy 模型交接保留同一轮，工具创建时间不改变单次、本轮或会话的测速口径", async () => {
  const s = newAgySession();
  try {
    const read = () => roundTrip(s.home, "antigravity", s.conversationId);
    const addStream = (executionId: string) => {
      const planner = s.addStep(15, 3);
      s.addGen(genBlob({
        slug: "gemini-pro-orchestrator", executionId, stepIndices: [planner],
        output: 400, ttftMs: 2_000, decodeMs: 4_000,
      }));
    };
    s.addStep(14, 3);
    addStream("plan");
    const initial = await read();
    assert.equal(initial.turnSpeed?.tokensPerSecond, 100);
    assert.equal(initial.turnSpeed?.requestTokensPerSecond, 400 / 6);
    assert.equal(initial.turnSpeed?.rateIncludesWait, undefined);

    // The tool appears with the first visible chunk. Keep both the native
    // 302 ms stream and the full 22.802 s request, whatever caused the gap.
    const start = T0 + 6_000;
    const visible = start + 22_500;
    const planner = s.addStep(15, 3, stepMetaBlob({
      createdAt: start, viewableAt: visible, finishedGeneratingAt: visible + 302,
    }));
    const tool = s.addStep(132, 3, stepMetaBlob({
      createdAt: visible + 1, startedAt: visible + 305, completedAt: visible + 5_305,
      hasToolCall: true,
    }));
    s.addGen(genBlob({
      slug: "gemini-flash-worker-agy", executionId: "worker", stepIndices: [planner, tool],
      output: 7_181, ttftMs: 22_500, decodeMs: 302,
    }));
    const worker = await read();
    assert.equal(worker.totals?.turns, 1);
    assert.equal(worker.speed?.turns, 1);
    assert.equal(worker.turnSpeed?.samples, 2);
    assert.equal(worker.speed?.toolMs, 5_000);
    assert.equal(worker.speed?.ttftMs, 24_500);
    assert.equal(worker.speed?.decodeMs, 4_302);
    assert.equal(worker.speed?.latest?.tokensPerSecond, 7_181 / 0.302);
    assert.equal(worker.speed?.latest?.requestTokensPerSecond, 7_181 / 22.802);
    assert.equal(worker.last?.tokensPerSecond, worker.speed?.latest?.tokensPerSecond);
    assert.equal(worker.last?.requestTokensPerSecond, worker.speed?.latest?.requestTokensPerSecond);
    assert.equal(worker.turnSpeed?.tokensPerSecond, 7_581 / 4.302);
    assert.equal(worker.turnSpeed?.requestTokensPerSecond, 7_581 / 28.802);
    assert.equal(worker.speed?.tokensPerSecond, 7_581 / 4.302);
    assert.equal(worker.speed?.requestTokensPerSecond, 7_581 / 28.802);
    assert.match(pillLabel(worker), /^1 轮 2 步 · 流式 1\.8k t\/s · 含等待 263 t\/s/);

    // Handing control back creates a third execution, still in turn one.
    addStream("resume");
    const resumed = await read();
    assert.equal(resumed.speed?.turns, 1);
    assert.equal(resumed.turnSpeed?.tokensPerSecond, 7_981 / 8.302);
    assert.equal(resumed.turnSpeed?.requestTokensPerSecond, 7_981 / 34.802);
    assert.equal(resumed.speed?.latest?.tokensPerSecond, 100);
    assert.equal(resumed.last?.rateIncludesWait, undefined);

    // A new prompt starts a fresh turn even with a reused execution ID.
    s.addStep(14, 3);
    addStream("resume");
    const next = await read();
    assert.equal(next.totals?.turns, 2);
    assert.equal(next.last?.turn, 2);
    assert.equal(next.turnSpeed?.tokensPerSecond, 100);
    assert.equal(next.turnSpeed?.rateIncludesWait, undefined);
    assert.equal(next.speed?.tokensPerSecond, 8_381 / 12.302);
    assert.equal(next.speed?.requestTokensPerSecond, 8_381 / 40.802);
    assert.match(pillLabel(next), /^2 轮 4 步 · 流式 100 t\/s · 含等待 66\.7 t\/s ·/);
  } finally {
    s.cleanup();
  }
});

test("agy 子代理按父会话 ID 关联，缺失的子库不能误读最近活跃的会话", async () => {
  const s = newAgySession();
  try {
    s.addTurn(1, [genBlob({ input: 120, output: 60, cached: 200, ttftMs: 500, decodeMs: 500 })]);
    // Make this real conversation eligible for the legacy unclaimed DB fallback.
    rmSync(join(s.home, ".agy-acp-state", "sessions.json"));
    const db = new DatabaseSync(join(s.home, ".gemini/antigravity-cli/conversation_summaries.db"));
    db.exec(`
      CREATE TABLE conversation_summaries(conversation_id TEXT, parent_conversation_id TEXT, agent_name TEXT);
      INSERT INTO conversation_summaries VALUES ('missing','actual','research'), ('other','elsewhere','research');
    `);
    db.prepare("INSERT INTO conversation_summaries VALUES (?, 'actual', 'research')").run(s.conversationId);
    db.close();
    const sessionId = 'plugin:{"version":1,"data":{"sessionId":"actual"}}';
    const result = await collectSubagents(
      { list: async () => { throw new Error("unavailable"); } },
      "root", { home: s.home, provider: "antigravity", sessionId },
    );
    const { entries, partial } = await subagentUsageGet.output.parseAsync(result);
    assert.equal(partial, true);
    assert.equal(entries.length, 2);
    assert.equal(entries[0].usage, null);
    assert.equal(entries[1].usage?.totals?.output, 60);
    assert.match(pillLabel(entries[1].usage!), /1 轮 1 步 · 流式 120 t\/s · 含等待 60\.0 t\/s · 380 tok/);
  } finally {
    s.cleanup();
  }
});
