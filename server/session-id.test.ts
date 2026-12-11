/**
 * Paseo can expose a live agent with runtimeInfo.sessionId = null while the
 * native session id is already on persistence (fresh claude-dsccint/dev
 * sessions). The plugin must fall back to persistence instead of treating the
 * agent as having no session id.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { pickAgentSessionId } from "./session-id.ts";

test("runtimeInfo.sessionId 优先", () => {
  assert.equal(
    pickAgentSessionId({ sessionId: "runtime-id" }, { sessionId: "persist-id" }, "known-id"),
    "runtime-id",
  );
});

test("runtimeInfo.sessionId 为 null 时回退到 persistence.sessionId", () => {
  assert.equal(
    pickAgentSessionId({ sessionId: null }, { sessionId: "persist-id" }, null),
    "persist-id",
  );
});

test("persistence 只剩 nativeHandle 时也能取到", () => {
  assert.equal(
    pickAgentSessionId(undefined, { sessionId: null, nativeHandle: "native-id" }, null),
    "native-id",
  );
});

test("都为空时退回客户端已知的 sessionId，空字符串视为缺失", () => {
  assert.equal(pickAgentSessionId({ sessionId: " " }, null, "known-id"), "known-id");
  assert.equal(pickAgentSessionId(null, null, null), null);
});
