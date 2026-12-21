/**
 * The pill label mirrors the dsh status bar: turns/steps, speed, total tokens,
 * cache hit rate and context occupancy, with missing fields omitted.
 *
 *   node --test
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { LiveUsageSupported } from "../shared/rpc.ts";
import { fmtHit, fmtRate, pillLabel, tokenUsageLabel } from "./format.ts";

/** Minimal supported payload; every field the label reads is set per test. */
function payload(patch: Record<string, unknown>): LiveUsageSupported {
  return {
    supported: true,
    provider: "pi",
    sessionId: "sid",
    source: "pi-session",
    observedAt: Date.now(),
    sourceAgeMs: 0,
    inFlight: false,
    last: null,
    totals: null,
    context: null,
    cost: null,
    timing: null,
    ...patch,
  } as unknown as LiveUsageSupported;
}

test("详情和胶囊共用会话 token 总量，计入缓存读写，思考只计一次", () => {
  const data = payload({
    totals: { input: 100, cacheRead: 300, cacheWrite: 50, output: 200, reasoning: 80, hitPct: null },
    last: { input: 10, cacheRead: 40, cacheWrite: 0, output: 20, reasoning: 5, hitPct: null },
  });
  assert.equal(tokenUsageLabel(data), "650 tok");
  assert.equal(pillLabel(data), "650 tok");
  assert.equal(tokenUsageLabel({ ...data, totals: null }), "70 tok");
  assert.equal(tokenUsageLabel(payload({})), null);
});

test("完整数据：轮/步 + t/s + 总量 + 命中 + 上下文", () => {
  const label = pillLabel(
    payload({
      last: {
        turn: null,
        step: null,
        output: 700,
        reasoning: 100,
        input: 265,
        cacheRead: 149_504,
        cacheWrite: 0,
        stepMs: 19_000,
        tokensPerSecond: 36.8,
        hitPct: 99.99,
        endedAt: Date.now(),
      },
      speed: {
        output: 700,
        ttftMs: 14_000,
        decodeMs: 5_000,
        samples: 1,
        tokensPerSecond: 140,
        thinkMs: 600,
        outMs: 4_400,
        turns: 1,
        steps: 1,
        modelMs: 19_000,
        toolMs: 0,
        ttftAvgMs: 14_000,
        latest: {
          ttftMs: 14_000,
          decodeMs: 5_000,
          output: 700,
          tokensPerSecond: 140,
          at: Date.now(),
          thinkMs: 600,
        },
      },
      context: { used: 60_000, window: 200_000, pressure: null },
    }),
  );
  assert.equal(label, "1 轮 1 步 · 140 t/s · 150k tok · 命中 99.9% · 30% ctx");
});

test("中断后的空结算不会再把 t/s 从胶囊上抹掉，命中率退回会话总量", () => {
  const label = pillLabel(
    payload({
      last: {
        turn: null,
        step: null,
        output: 0,
        reasoning: 0,
        input: 0,
        cacheRead: 0,
        cacheWrite: 0,
        stepMs: 100,
        tokensPerSecond: null,
        hitPct: null,
        endedAt: Date.now(),
      },
      totals: {
        input: 1_000,
        cacheRead: 19_000,
        cacheWrite: 0,
        output: 2_000,
        hitPct: 95,
      },
      speed: {
        output: 2_000,
        ttftMs: 20_000,
        decodeMs: 10_000,
        samples: 4,
        tokensPerSecond: 200,
        thinkMs: 1_000,
        outMs: 9_000,
        turns: 2,
        steps: 4,
        modelMs: 30_000,
        toolMs: 0,
        ttftAvgMs: 5_000,
        latest: {
          ttftMs: 5_000,
          decodeMs: 2_500,
          output: 350,
          tokensPerSecond: 140,
          at: Date.now(),
          thinkMs: 200,
        },
      },
    }),
  );
  assert.equal(label, "2 轮 4 步 · 140 t/s · 22k tok · 命中 95%");
});

test("没有样本的 provider 退回单次调用墙钟与最近一次的用量", () => {
  const label = pillLabel(
    payload({
      last: {
        turn: null,
        step: null,
        output: 400,
        reasoning: 0,
        input: 100,
        cacheRead: 900,
        cacheWrite: 0,
        stepMs: 4_000,
        tokensPerSecond: 100,
        hitPct: 90,
        endedAt: Date.now(),
      },
    }),
  );
  assert.equal(label, "100 t/s · 1.4k tok · 命中 90%");
});

test("最近一次采样的解码窗口太短时，退到会话解码速度而不是含首字的墙钟", () => {
  const label = pillLabel(
    payload({
      last: {
        turn: null,
        step: null,
        output: 66,
        reasoning: 0,
        input: 200,
        cacheRead: 90_000,
        cacheWrite: 0,
        stepMs: 8_149,
        tokensPerSecond: 8.1,
        hitPct: 96,
        endedAt: Date.now(),
      },
      speed: {
        output: 5_000,
        ttftMs: 60_000,
        decodeMs: 25_000,
        samples: 12,
        tokensPerSecond: 200,
        thinkMs: 5_000,
        outMs: 20_000,
        turns: 3,
        steps: 12,
        modelMs: 85_000,
        toolMs: 0,
        ttftAvgMs: 5_000,
        latest: {
          ttftMs: 7_923,
          decodeMs: 219,
          output: 66,
          tokensPerSecond: null,
          at: Date.now(),
          thinkMs: 0,
        },
      },
    }),
  );
  assert.equal(label, "3 轮 12 步 · 200 t/s · 90k tok · 命中 96%");
});

test("agy 两种速度取自同一范围，缺失的流式速度不会用其他轮次补齐", () => {
  const data = payload({
    source: "agy-db",
    provider: "antigravity",
    turnSpeed: { tokensPerSecond: null, requestTokensPerSecond: 100 },
    speed: { tokensPerSecond: 200, requestTokensPerSecond: 90 },
  });
  assert.equal(pillLabel(data), "含等待 100 t/s");
  assert.equal(fmtRate(data.speed), "流式 200 t/s · 含等待 90.0 t/s");
  assert.equal(fmtRate({ tokensPerSecond: 100, requestTokensPerSecond: null }), "流式 100 t/s");
  assert.equal(fmtRate({ tokensPerSecond: null, requestTokensPerSecond: null }), null);
});

test("命中率不把 99.8 抖成 100", () => {
  assert.equal(fmtHit(99.82), "99.8");
  assert.equal(fmtHit(99.999), "99.9");
  assert.equal(fmtHit(96.4), "96");
  assert.equal(fmtHit(7.25), "7.3");
  assert.equal(fmtHit(null), null);
});

test("只有上下文占用时也显示，不支持时是「–」", () => {
  assert.equal(
    pillLabel(payload({ context: { used: 120_000, window: 200_000, pressure: null } })),
    "60% ctx",
  );
  assert.equal(pillLabel({ supported: false, reason: "no usage source" }), "–");
  assert.equal(pillLabel(undefined), "…");
});
