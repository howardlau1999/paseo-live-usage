/**
 * OpenCode v2 SQLite adapter tests: exact tokens (reasoning normalised into
 * output), OpenCode's own decode-rate formula, reasoning/tool timing, and
 * incremental updates of in-flight assistant rows.
 *
 *   node --test
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { collectUsage } from "./collect.ts";
import { newOpencodeSession } from "./opencode-fixture.ts";

const T0 = 1_800_000_000_000;

function approx(actual: number | null | undefined, expected: number): void {
  assert.ok(actual !== null && actual !== undefined, "expected a number, got nullish");
  assert.ok(Math.abs(actual - expected) < 1e-6, `${actual} != ${expected}`);
}

test("OpenCode 会话：精确 token、推理并入输出、解码公式、思考/工具拆分", () => {
  const s = newOpencodeSession();
  try {
    const user1 = s.addUser(T0);
    assert.ok(user1);
    const a1 = s.addAssistant({
      created: T0 + 100,
      firstToken: T0 + 600,
      streamed: T0 + 2_600,
      completed: T0 + 5_000,
      tokens: { input: 1_000, output: 100, reasoning: 50, cacheRead: 9_000, cacheWrite: 0 },
      cost: 0.01,
    });
    s.addPart(a1, { type: "reasoning", created: T0 + 600, completed: T0 + 1_600 });
    s.addPart(a1, { type: "tool", created: T0 + 2_600, ran: T0 + 2_700, completed: T0 + 4_700 });

    const a2 = s.addAssistant({
      created: T0 + 5_100,
      firstToken: T0 + 5_500,
      streamed: T0 + 8_100,
      completed: T0 + 8_200,
      tokens: { input: 2_000, output: 150, reasoning: 50, cacheRead: 18_000, cacheWrite: 0 },
    });
    s.addPart(a2, { type: "reasoning", created: T0 + 5_500, completed: T0 + 6_700 });

    s.addUser(T0 + 9_000);
    const b1 = s.addAssistant({
      created: T0 + 9_100,
      firstToken: T0 + 9_600,
      streamed: T0 + 11_600,
      completed: T0 + 11_700,
      tokens: { input: 500, output: 100, reasoning: 100, cacheRead: 4_500, cacheWrite: 0 },
    });
    s.addPart(b1, { type: "reasoning", created: T0 + 9_600, completed: T0 + 10_900 });
    // Parallel tool batch: union wall clock, not sum.
    s.addPart(b1, { type: "tool", created: T0 + 11_600, ran: T0 + 11_600, completed: T0 + 12_100 });
    s.addPart(b1, { type: "tool", created: T0 + 11_650, ran: T0 + 11_650, completed: T0 + 12_350 });

    s.setSession({
      input: 3_500,
      output: 350,
      reasoning: 200,
      cacheRead: 31_500,
      cacheWrite: 0,
      cost: 1.25,
      timeUpdated: T0 + 12_400,
    });

    const snapshot = collectUsage("agent-oc", {
      provider: "opencode",
      sessionId: s.sessionId,
      lastUsage: {
        contextWindowUsedTokens: 60_000,
        contextWindowMaxTokens: 200_000,
      },
      home: s.home,
    });
    assert.ok(snapshot);
    assert.equal(snapshot.source, "opencode-db");
    assert.equal(snapshot.inFlight, false);
    assert.deepEqual(snapshot.cost, { value: 1.25, currency: "USD" });
    assert.deepEqual(snapshot.context, { used: 60_000, window: 200_000, pressure: null });

    // Totals come straight from session_v2, with output = output + reasoning.
    assert.equal(snapshot.totals?.input, 3_500);
    assert.equal(snapshot.totals?.cacheRead, 31_500);
    assert.equal(snapshot.totals?.output, 550);
    assert.equal(snapshot.totals?.reasoning, 200);
    assert.equal(snapshot.totals?.turns, 2);
    assert.equal(snapshot.totals?.steps, 3);
    approx(snapshot.totals?.hitPct, 90);

    // Whole-session decode rate matches OpenCode's own formula.
    assert.equal(snapshot.speed?.turns, 2);
    assert.equal(snapshot.speed?.steps, 3);
    assert.equal(snapshot.speed?.output, 550);
    assert.equal(snapshot.speed?.ttftMs, 1_400);
    assert.equal(snapshot.speed?.decodeMs, 6_600);
    assert.equal(snapshot.speed?.samples, 3);
    approx(snapshot.speed?.tokensPerSecond, 550 / 6.6);
    assert.equal(snapshot.speed?.thinkMs, 3_500);
    assert.equal(snapshot.speed?.outMs, 3_100);
    assert.equal(snapshot.speed?.toolMs, 2_750);
    assert.equal(snapshot.speed?.modelMs, 8_000);
    approx(snapshot.speed?.ttftAvgMs, 1_400 / 3);
    assert.ok(snapshot.speed?.latest);
    assert.equal(snapshot.speed.latest.ttftMs, 500);
    assert.equal(snapshot.speed.latest.decodeMs, 2_000);
    assert.equal(snapshot.speed.latest.output, 200);
    approx(snapshot.speed.latest.tokensPerSecond, 100);
    assert.equal(snapshot.speed.latest.thinkMs, 1_300);
    assert.equal(snapshot.speed.latest.at, T0 + 11_700);

    // Newest call: exact buckets + decode-window rate (not the 2600ms wall clock).
    assert.equal(snapshot.last?.turn, 2);
    assert.equal(snapshot.last?.step, 3);
    assert.equal(snapshot.last?.output, 200);
    assert.equal(snapshot.last?.reasoning, 100);
    assert.equal(snapshot.last?.input, 500);
    assert.equal(snapshot.last?.cacheRead, 4_500);
    assert.equal(snapshot.last?.stepMs, 2_600);
    approx(snapshot.last?.tokensPerSecond, 100);
    approx(snapshot.last?.hitPct, 90);
    assert.equal(snapshot.last?.endedAt, T0 + 11_700);

    // Latest turn aggregates only steps after the newest user prompt.
    assert.equal(snapshot.turnSpeed?.turn, 2);
    assert.equal(snapshot.turnSpeed?.output, 200);
    assert.equal(snapshot.turnSpeed?.ttftMs, 500);
    assert.equal(snapshot.turnSpeed?.decodeMs, 2_000);
    assert.equal(snapshot.turnSpeed?.samples, 1);
    approx(snapshot.turnSpeed?.tokensPerSecond, 100);
    assert.equal(snapshot.turnSpeed?.thinkMs, 1_300);
    assert.equal(snapshot.turnSpeed?.outMs, 700);
    assert.equal(snapshot.turnSpeed?.modelMs, 2_500);
  } finally {
    s.cleanup();
  }
});

test("增量轮询：进行中的 assistant 行补齐 token 后只计一次，即使 time_updated 未变", () => {
  const s = newOpencodeSession();
  try {
    s.addUser(T0);
    const a1 = s.addAssistant({ created: T0 + 100, timeUpdated: T0 + 100 });
    const seq = s.assistantSeq(a1);

    const first = collectUsage("agent-oc", {
      provider: "opencode",
      sessionId: s.sessionId,
      lastUsage: null,
      home: s.home,
    });
    assert.ok(first);
    assert.equal(first.inFlight, true);
    assert.equal(first.totals, null);
    assert.equal(first.last, null);
    assert.equal(first.speed?.steps, 0);

    // Same time_updated as the first poll: signature-based change detection must
    // still notice the newly written time/tokens, and the row must not count twice.
    s.updateAssistant(a1, seq, {
      created: T0 + 100,
      firstToken: T0 + 500,
      streamed: T0 + 1_500,
      completed: T0 + 1_600,
      tokens: { input: 100, output: 200, reasoning: 50, cacheRead: 900, cacheWrite: 0 },
      timeUpdated: T0 + 100,
    });
    s.setSession({
      input: 100,
      output: 200,
      reasoning: 50,
      cacheRead: 900,
      cacheWrite: 0,
      timeUpdated: T0 + 1_600,
    });

    const second = collectUsage("agent-oc", {
      provider: "opencode",
      sessionId: s.sessionId,
      lastUsage: null,
      home: s.home,
    });
    assert.ok(second);
    assert.equal(second.inFlight, false);
    assert.equal(second.speed?.steps, 1);
    assert.equal(second.speed?.output, 250);
    assert.equal(second.speed?.ttftMs, 400);
    assert.equal(second.speed?.decodeMs, 1_000);
    assert.equal(second.speed?.samples, 1);
    approx(second.speed?.tokensPerSecond, 250);
    assert.equal(second.totals?.output, 250);
    assert.equal(second.totals?.steps, 1);

    // A third poll with no DB changes keeps identical numbers (no double count).
    const third = collectUsage("agent-oc", {
      provider: "opencode",
      sessionId: s.sessionId,
      lastUsage: null,
      home: s.home,
    });
    assert.ok(third);
    assert.equal(third.speed?.steps, 1);
    assert.equal(third.speed?.output, 250);
    assert.equal(third.totals?.output, 250);
  } finally {
    s.cleanup();
  }
});

test("没有该 session 或数据库不存在时返回 null，交给 Paseo lastUsage 兜底", () => {
  const s = newOpencodeSession();
  try {
    assert.equal(
      collectUsage("agent-oc", {
        provider: "opencode",
        sessionId: "ses_missing",
        lastUsage: null,
        home: s.home,
      }),
      null,
    );
    const empty = newOpencodeSession();
    try {
      assert.equal(
        collectUsage("agent-oc", {
          provider: "opencode",
          sessionId: empty.sessionId,
          lastUsage: null,
          home: "/nonexistent-opencode-home",
        }),
        null,
      );
    } finally {
      empty.cleanup();
    }
  } finally {
    s.cleanup();
  }
});
