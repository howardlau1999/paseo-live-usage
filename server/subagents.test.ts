import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { pillLabel, subagentSummary } from "../client/format.ts";
import { subagentUsageGet } from "../shared/rpc.ts";
import { newCodexSession, T0 } from "./codex-fixture.ts";
import { collectUsage } from "./collect.ts";
import { newOpencodeSession } from "./opencode-fixture.ts";
import { toUsagePayload } from "./payload.ts";
import { collectSubagents } from "./subagents.ts";

function directory(...pages: unknown[][]) {
  return {
    async list({ page }: { page: { cursor?: string } }) {
      const index = Number(page.cursor ?? 0);
      return {
        entries: (pages[index] ?? []).map(agent => ({ agent })),
        pageInfo: { nextCursor: pages[index + 1] ? String(index + 1) : null },
      };
    },
  } as unknown as Parameters<typeof collectSubagents>[0];
}

const labels = { "paseo.parent-agent-id": "root" };

test("Codex 子日志跳过继承的历史，归档后仍可通过索引读取并与 Paseo 去重", async () => {
  const s = newCodexSession("child-session");
  try {
    const parent = { home: s.home, provider: "codex", sessionId: "parent-session" };
    const root = join(s.home, ".codex");
    const parentPath = join(root, "sessions", "rollout-parent-session.jsonl");
    const spawn = { type: "SubAgentActivity", kind: "started", agent_thread_id: s.sessionId, agent_path: "/root/tester" };
    writeFileSync(parentPath, JSON.stringify({ payload: { type: "item_completed", item: spawn } }) + "\n");
    s.push("session_meta", T0, { id: s.sessionId, subagent_history_start_ordinal: 4 });
    s.taskStarted("inherited", T0);
    s.item("inherited", "AgentMessage", T0 + 50, T0 + 500);
    s.tokenCount(T0 + 500, { output: 800 });
    s.taskStarted("own", T0 + 1_000);
    s.item("own", "AgentMessage", T0 + 2_000, T0 + 4_000);
    s.tokenCount(T0 + 4_000, { output: 100 });
    s.taskComplete("own", T0 + 4_000, {
      startedAtSec: T0 / 1000 + 1, completedAtSec: T0 / 1000 + 4, durationMs: 3_000,
    });
    s.write();
    const result = await subagentUsageGet.output.parseAsync(await collectSubagents(directory(), "root", parent));
    assert.equal(result.entries.length, 1);
    const child = result.entries[0];
    assert.equal(child.name, "tester");
    assert.ok(child.usage);
    assert.equal(child.usage.speed?.turns, 1);
    assert.equal(child.usage.speed?.steps, 1);
    assert.equal(child.usage.speed?.tokensPerSecond, 50);
    assert.equal(child.usage.timing?.totalMs, 3_000);

    mkdirSync(join(root, "archived_sessions"));
    const path = join(root, "archived_sessions", "rollout-child-session.jsonl");
    renameSync(s.path, path);
    const db = new DatabaseSync(join(root, "state_5.sqlite"));
    db.exec(`
      CREATE TABLE thread_spawn_edges(parent_thread_id TEXT, child_thread_id TEXT);
      CREATE TABLE threads(id TEXT, rollout_path TEXT, agent_path TEXT, agent_nickname TEXT);
      INSERT INTO thread_spawn_edges VALUES ('parent-session','child-session'), ('other','unrelated');
    `);
    db.prepare("INSERT INTO threads VALUES (?, ?, NULL, 'Alice')").run(s.sessionId, path);
    db.close();
    const agents = directory([
      { id: "duplicate", labels, provider: "codex-alt", persistence: { sessionId: s.sessionId } },
      { id: "self", labels, provider: "codex", runtimeInfo: { sessionId: parent.sessionId } },
      { id: "unrelated", labels: {}, provider: "pi" },
    ], [
      { id: "remote", labels, provider: "custom", lastUsage: { inputTokens: 90, outputTokens: 10 } },
    ]);
    const { entries, partial } = await collectSubagents(agents, "root", parent);
    assert.equal(partial, false);
    assert.equal(entries.length, 2);
    assert.equal(entries[0].name, "Alice");
    assert.equal(entries[0].usage?.totals?.output, 100);
    assert.match(pillLabel(entries[1].usage!), /100 tok/);
    assert.deepEqual(subagentSummary(entries, child.usage, partial), {
      subtotal: "已统计 1/2 个 · 1.1k tok", combined: null,
    });
  } finally {
    s.cleanup();
  }
});

test("Claude 子代理增量统计自己的侧链提问，按消息 ID 去重，工具回执不计轮", async () => {
  const home = mkdtempSync(join(tmpdir(), "claude-subagents-"));
  try {
    const parent = { home, provider: "claude-custom", sessionId: "main" };
    const project = join(home, ".claude-custom", "projects", "project");
    const dir = join(project, "main", "subagents");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(project, "main.jsonl"), "");
    const path = join(dir, "agent-worker.jsonl");
    const append = (row: object) => appendFileSync(path, JSON.stringify({ ...row, isSidechain: true }) + "\n");
    const reply = (id: string) => ({
      type: "assistant", message: { id, usage: { input_tokens: 12, output_tokens: 30 } },
    });
    append({ type: "user", promptId: "p1", message: { content: "test" } });
    append(reply("m1"));
    append(reply("m1"));
    const first = await collectSubagents(directory(), "root", parent);
    assert.equal(first.entries.length, 1);
    assert.match(pillLabel(first.entries[0].usage!), /^1 轮 1 步 · 42 tok/);
    writeFileSync(join(dir, "agent-worker.meta.json"), JSON.stringify({ agentType: "Explore" }));
    append({ type: "user", message: { content: [{ type: "tool_result" }] } });
    append(reply("m2"));
    const second = await collectSubagents(directory(), "root", parent);
    assert.equal(second.entries[0].name, "Explore · worker");
    assert.match(pillLabel(second.entries[0].usage!), /^1 轮 2 步 · 84 tok/);
    for (const agentId of ["worker", "inline"]) {
      appendFileSync(join(project, "main.jsonl"), JSON.stringify({
        ...reply("m1"), agentId, isSidechain: true,
      }) + "\n");
    }
    assert.equal(collectUsage("root", { ...parent, lastUsage: null })?.totals, null);
    const third = await collectSubagents(directory(), "root", parent);
    assert.equal(third.entries.length, 2);
    assert.equal(third.entries[0].usage?.totals?.output, 60);
    assert.equal(third.entries[1].usage?.totals?.output, 30);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("OpenCode 只统计直属子会话，合计包含缓存，推理 token 只算一次", async () => {
  const s = newOpencodeSession();
  try {
    const parent = { home: s.home, provider: "opencode", sessionId: s.sessionId };
    s.setSession({ input: 100, output: 30, timeUpdated: T0 });
    s.db.exec(`
      INSERT INTO session_v2 (id, parent_id, agent, tokens_input, tokens_cache_read, tokens_cache_write,
                               tokens_output, tokens_reasoning, time_updated)
      VALUES ('worker','ses_test','explore',10,100,20,25,5,1),
             ('other','worker','explore',10,100,20,25,5,1);
    `);
    const snapshot = collectUsage("root", { ...parent, lastUsage: null });
    assert.ok(snapshot);
    const main = toUsagePayload(snapshot, parent.provider, parent.sessionId);
    const { entries } = await collectSubagents(directory(), "root", parent);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].name, "explore · worker");
    assert.deepEqual(subagentSummary(entries, main, false), { subtotal: "160 tok", combined: "290 tok" });
    assert.equal(subagentSummary(entries, main, true).combined, null);
    assert.equal(subagentSummary(entries, { ...main, source: "droid-session" }, false).combined, null);
  } finally {
    s.cleanup();
  }
});
