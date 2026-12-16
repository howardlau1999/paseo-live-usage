import type { PaseoApi } from "@getpaseo/client";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import type { SubagentUsage } from "../shared/rpc.ts";
import { agyConversationId } from "./antigravity-usage.ts";
import {
  claudeInlineChildren, claudeSessionPath, claudeSnapshot, codexChildThreads, codexSessionPath, codexSnapshot,
  collectUsage, unwrapPluginSessionId, type CollectInput, type UsageSnapshot,
} from "./collect.ts";
import { toUsagePayload } from "./payload.ts";
import { pickAgentSessionId } from "./session-id.ts";

interface Child {
  provider: string;
  sessionId: string | null;
  agentId?: string;
  name: string;
  read: () => UsageSnapshot | null;
}

interface Link {
  id: string;
  name: string | null;
  path?: string | null;
}

function childSnapshot(agentId: string, input: CollectInput & { home: string }) {
  // The legacy agy reader can guess the newest unclaimed DB for a new session.
  // An archived or missing child must never borrow another conversation.
  if (input.provider === "antigravity" || input.provider === "antigravity-cli") {
    const id = unwrapPluginSessionId(input.sessionId);
    if (id) {
      const conversation = agyConversationId(id, input.home);
      if (!existsSync(join(input.home, ".gemini/antigravity-cli/conversations", `${conversation}.db`))) {
        return collectUsage(agentId, { ...input, sessionId: null });
      }
    }
  }
  return collectUsage(agentId, input);
}

/** Only the details RPC opens these indexes. The usage readers own their own cursors. */
function links(dbPath: string, sql: string, parent: string): Link[] {
  if (!existsSync(dbPath)) return [];
  const sqlite = process.getBuiltinModule("node:sqlite");
  if (!sqlite) return [];
  const db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
  try {
    return db.prepare(sql).all(parent) as unknown as Link[];
  } finally {
    db.close();
  }
}

function claudeChildren(home: string, provider: string, sessionId: string): Child[] {
  const parent = claudeSessionPath(home, provider, sessionId);
  if (!parent) return [];
  const dir = join(parent.slice(0, -".jsonl".length), "subagents");
  const inline = claudeInlineChildren(parent, Date.now());
  const children: Child[] = [];
  const files = existsSync(dir) ? readdirSync(dir).sort() : [];
  for (const file of files) {
    const id = /^agent-([\w-]+)\.jsonl$/.exec(file)?.[1];
    if (!id) continue;
    let role = "Claude";
    try {
      const meta = JSON.parse(readFileSync(join(dir, `agent-${id}.meta.json`), "utf8"));
      if (typeof meta.agentType === "string" && meta.agentType) role = meta.agentType;
    } catch {
      // The transcript can precede its optional metadata.
    }
    children.push({
      provider, sessionId: id, name: `${role} · ${id.slice(-6)}`,
      read: () => {
        const child = claudeSnapshot(join(dir, file), Date.now(), true);
        return child.totals ? child : inline.get(id) ?? child;
      },
    });
  }
  for (const [id, snapshot] of inline) {
    children.push({ provider, sessionId: id, name: `Claude · ${id.slice(-6)}`, read: () => snapshot });
  }
  return children;
}

function codexChildren(home: string, provider: string, sessionId: string): Child[] {
  const parent = codexSessionPath(home, provider, sessionId);
  if (!parent) return [];
  // Keep custom CODEX_HOME and archived rollouts in the same store as the parent.
  const root = parent.match(/^(.*)\/(?:sessions|archived_sessions)\//)?.[1];
  let rows: Link[] = [];
  if (root) {
    const index = readdirSync(root).filter(file => /^state_\d+\.sqlite$/.test(file))
      .sort((a, b) => b.localeCompare(a, "en", { numeric: true }))[0];
    if (index) {
      try {
        rows = links(join(root, index), `
          SELECT e.child_thread_id AS id, COALESCE(t.agent_path, t.agent_nickname) AS name,
                 t.rollout_path AS path
          FROM thread_spawn_edges e LEFT JOIN threads t ON t.id = e.child_thread_id
          WHERE e.parent_thread_id = ? ORDER BY e.child_thread_id`, sessionId);
      } catch {
        // Older schemas can still have the spawn events in the parent rollout.
      }
    }
  }
  if (!rows.length) {
    rows = Array.from(codexChildThreads(parent), ([id, name]) => ({ id, name }));
  }
  return rows.map(({ id, name, path }) => ({
    provider, sessionId: id, name: name?.replace(/^\/root\//, "") || `Codex · ${id.slice(-6)}`,
    read: () => {
      const file = path && basename(path).endsWith(`${id}.jsonl`) && existsSync(path)
        ? path : codexSessionPath(home, provider, id);
      return file ? codexSnapshot(file, Date.now()) : null;
    },
  }));
}

function nativeChildren(home: string, provider: string, sessionId: string): Child[] {
  if (/^claude(?:-|$)/.test(provider)) return claudeChildren(home, provider, sessionId);
  if (/^codex(?:-|$)/.test(provider)) return codexChildren(home, provider, sessionId);
  const agy = provider === "antigravity" || provider === "antigravity-cli";
  if (!agy && !/^opencode(?:-|$)/.test(provider)) return [];
  const agyDir = join(home, ".gemini", "antigravity-cli");
  const rows = agy
    ? links(join(agyDir, "conversation_summaries.db"),
        "SELECT conversation_id AS id, agent_name AS name FROM conversation_summaries WHERE parent_conversation_id = ? ORDER BY conversation_id",
        agyConversationId(sessionId, home))
    : links(join(home, ".local/share/opencode/opencode.db"),
        "SELECT id, agent AS name FROM session_v2 WHERE parent_id = ? ORDER BY id", sessionId);
  return rows.map(({ id, name }) => ({
    provider, sessionId: id, name: `${name || provider} · ${id.slice(-6)}`,
    read: () => childSnapshot(id, { home, provider, sessionId: id, lastUsage: null }),
  }));
}

/** Count direct children once, even when Paseo and a provider expose the same session. */
export async function collectSubagents(
  agents: Pick<PaseoApi["agents"], "list">,
  agentId: string,
  parent: Pick<CollectInput, "provider" | "sessionId" | "home">,
) {
  const home = parent.home ?? homedir();
  const sessionId = unwrapPluginSessionId(parent.sessionId);
  const children: Child[] = [];
  let partial = false;
  try {
    if (sessionId && parent.provider) children.push(...nativeChildren(home, parent.provider, sessionId));
  } catch {
    partial = true;
  }
  try {
    let cursor: string | undefined;
    do {
      const page = await agents.list({
        filter: { labels: { "paseo.parent-agent-id": agentId }, includeArchived: true },
        page: { limit: 200, cursor },
      });
      for (const { agent } of page.entries) {
        if (agent.id === agentId || agent.labels?.["paseo.parent-agent-id"] !== agentId) continue;
        const id = pickAgentSessionId(agent.runtimeInfo, agent.persistence, null);
        const provider = agent.provider;
        children.push({
          agentId: agent.id, provider, sessionId: unwrapPluginSessionId(id),
          name: agent.title?.trim().slice(0, 64) || `${provider} · ${agent.id.slice(-6)}`,
          read: () => childSnapshot(agent.id, {
            home, provider, sessionId: id, lastUsage: agent.lastUsage ?? null,
            running: agent.status === "running" || agent.activeTurn != null,
          }),
        });
      }
      cursor = page.pageInfo.nextCursor ?? undefined;
    } while (cursor);
  } catch {
    partial = true;
  }

  const entries: SubagentUsage[] = [];
  const seen = new Set([sessionKey(parent.provider, sessionId)]);
  for (const child of children) {
    const id = child.sessionId ? sessionKey(child.provider, child.sessionId) : `paseo:${child.agentId}`;
    if (seen.has(id)) continue;
    seen.add(id);
    let usage = null;
    try {
      const snapshot = child.read();
      if (snapshot) usage = toUsagePayload(snapshot, child.provider, child.sessionId);
    } catch {
      // A removed or damaged child should not hide its siblings.
    }
    entries.push({ id, provider: child.provider, name: child.name, usage });
  }
  return { entries, partial };
}

function sessionKey(provider: string | null, id: string | null): string {
  const family = provider?.match(/^(codex|claude|opencode|antigravity)(?:-|$)/)?.[1] ?? provider;
  return `${family}:${id}`;
}
