/**
 * Custom `extends: "claude"` / `extends: "codex"` providers use their own
 * CLAUDE_CONFIG_DIR / CODEX_HOME (claude-dsccint, codex-highfive, …). The
 * collector must resolve those from Paseo's provider config (and scan ~/.claude*
 * / ~/.codex* as a fallback), instead of reading only ~/.claude / ~/.codex.
 *
 *   node --test server/provider-config.test.ts
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import { collectUsage } from "./collect.ts";
import { newCodexSession, T0 } from "./codex-fixture.ts";

function writeClaudeTranscript(
  projectsRoot: string,
  sessionId: string,
): void {
  const dir = join(projectsRoot, "--test-cwd--");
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
    {
      type: "cost-state",
      sessionId,
      totalCostUSD: 0.25,
      totalAPIDuration: 5_000,
      totalToolDuration: 0,
      modelUsage: {},
    },
  ];
  writeFileSync(
    join(dir, `${sessionId}.jsonl`),
    `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`,
  );
}

function writeProviderConfig(
  home: string,
  providers: Record<string, { env?: Record<string, string> }>,
): void {
  const dir = join(home, ".paseo");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "config.json"), JSON.stringify({ agents: { providers } }));
}

test("自定义 Claude provider 按 CLAUDE_CONFIG_DIR 找会话，不扫 ~/.claude 也能命中", () => {
  const home = mkdtempSync(join(tmpdir(), "live-usage-claude-custom-"));
  const sessionId = "11111111-2222-3333-4444-555555555555";
  try {
    const customHome = join(home, "custom-claude-home");
    writeClaudeTranscript(join(customHome, "projects"), sessionId);
    writeProviderConfig(home, {
      "claude-custom": { env: { CLAUDE_CONFIG_DIR: customHome } },
    });

    const snapshot = collectUsage("a-claude-custom", {
      provider: "claude-custom",
      sessionId,
      lastUsage: null,
      home,
    });
    assert.ok(snapshot);
    assert.equal(snapshot.source, "claude-session");
    assert.equal(snapshot.totals?.output, 5);
    assert.deepEqual(snapshot.cost, { value: 0.25, currency: "USD" });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("未在 Paseo config 声明的自定义 Claude 目录（~/.claude-*）也能兜底扫描到", () => {
  const home = mkdtempSync(join(tmpdir(), "live-usage-claude-scan-"));
  const sessionId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  try {
    writeClaudeTranscript(
      join(home, ".claude-alt", "projects"),
      sessionId,
    );
    const snapshot = collectUsage("a-claude-alt", {
      provider: "claude-alt",
      sessionId,
      lastUsage: null,
      home,
    });
    assert.ok(snapshot);
    assert.equal(snapshot.source, "claude-session");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("自定义 Codex provider（codex-highfive）按 CODEX_HOME 读 archived_sessions", () => {
  const s = newCodexSession("99999999-8888-7777-6666-555555555555");
  try {
    s.taskStarted("turn-1", T0);
    s.item("turn-1", "AgentMessage", T0 + 1_000, T0 + 3_000);
    s.tokenCount(T0 + 3_000, { output: 100, reasoning: 20 });
    s.taskComplete("turn-1", T0 + 4_000, {
      startedAtSec: T0 / 1_000,
      completedAtSec: (T0 + 4_000) / 1_000,
      durationMs: 4_000,
      ttftMs: 1_500,
    });
    s.write();

    // Move the rollout to $CODEX_HOME/archived_sessions, as codex-highfive does,
    // and point Paseo's provider config at that custom home.
    const customHome = join(s.home, ".codex-highfive");
    const archived = join(customHome, "archived_sessions");
    mkdirSync(archived, { recursive: true });
    renameSync(s.path, join(archived, basename(s.path)));
    rmSync(join(s.home, ".codex"), { recursive: true, force: true });
    writeProviderConfig(s.home, {
      "codex-highfive": { env: { CODEX_HOME: customHome } },
    });

    const snapshot = collectUsage("a-codex-highfive", {
      provider: "codex-highfive",
      sessionId: s.sessionId,
      lastUsage: null,
      home: s.home,
    });
    assert.ok(snapshot);
    assert.equal(snapshot.source, "codex-session");
    assert.equal(snapshot.last?.output, 100);
    assert.equal(snapshot.last?.reasoning, 20);
    assert.equal(snapshot.turnSpeed?.output, 100);
  } finally {
    s.cleanup();
  }
});
