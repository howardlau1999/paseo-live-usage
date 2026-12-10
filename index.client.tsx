import type { PluginButtonRegistration, PluginClientContext } from "@getpaseo/plugin/client";
import type { PaseoAgent } from "@getpaseo/client";
import { createPillIcon, UsageDetails } from "./client/pill.tsx";

const PILL_STYLE_ID = "live-usage-wide-composer-pill";
// Paseo's composer pill button hard-codes maxWidth:160, truncating our
// multi-metric label even on desktop. Dynamic plugin buttons (addComposerPill)
// render without a testID, only with aria-label equal to the button title
// ("实时用量"); also keep the legacy ComposerPill testID selector. Web/Electron
// only — native hosts ignore the style tag.
const PILL_CSS = [
  '[aria-label="实时用量"] { max-width: min(85vw, 520px) !important; }',
  '[data-testid^="plugin-composer-pill-live-usage-"] { max-width: min(85vw, 520px) !important; }',
].join("\n");

interface StyleElement {
  id: string;
  textContent: string | null;
  remove(): void;
}

interface StyleDocument {
  getElementById(id: string): StyleElement | null;
  createElement(tag: string): StyleElement;
  head: { appendChild(node: unknown): void } | null;
}

function installWidePillStyle(): () => void {
  const doc = (globalThis as { document?: StyleDocument }).document;
  if (!doc || !doc.head) return () => undefined;
  const existing = doc.getElementById(PILL_STYLE_ID);
  if (existing) {
    existing.textContent = PILL_CSS;
    return () => undefined;
  }
  const style = doc.createElement("style");
  style.id = PILL_STYLE_ID;
  style.textContent = PILL_CSS;
  doc.head.appendChild(style);
  return () => {
    doc.getElementById(PILL_STYLE_ID)?.remove();
  };
}

/**
 * One composer pill per open agent. The daemon picks the provider adapter (dsh,
 * opencode, pi, claude, codex, …) and answers `supported: false` only when there
 * is no usage source at all; the pill then shows "–".
 */
export default function contribute(client: PluginClientContext) {
  let disposed = false;
  let subscription: { release(): Promise<void> } | null = null;
  const removeWideStyle = installWidePillStyle();
  const pills = new Map<string, { workspaceId: string; handle: PluginButtonRegistration }>();

  const remove = (agentId: string) => {
    pills.get(agentId)?.handle.remove();
    pills.delete(agentId);
  };

  const upsert = (agent: PaseoAgent) => {
    if (disposed) return;
    const workspaceId = agent.workspaceId;
    if (!workspaceId || agent.status === "closed" || agent.archivedAt) {
      remove(agent.id);
      return;
    }
    if (pills.get(agent.id)?.workspaceId === workspaceId) return;
    remove(agent.id);

    const ref: { handle: PluginButtonRegistration | null } = { handle: null };
    ref.handle = client.addComposerPill({
      id: `live-usage-${agent.id}`,
      workspaceId,
      agentId: agent.id,
      button: {
        title: "实时用量",
        icon: createPillIcon(() => ref.handle, agent.id),
        label: "…",
        behavior: { kind: "popover", Content: UsageDetails },
      },
    });
    pills.set(agent.id, { workspaceId, handle: ref.handle });
  };

  void (async () => {
    try {
      const directory = await client.paseo.agents.list({ subscribe: {}, page: { limit: 200 } });
      if (disposed) {
        await directory.subscription?.release().catch(() => undefined);
        return;
      }
      subscription = directory.subscription ?? null;
      for (const { agent } of directory.entries) upsert(agent);
      directory.subscription?.subscribe({
        snapshot: ({ entries }) => {
          if (!disposed) for (const { agent } of entries) upsert(agent);
        },
        update: (message) => {
          if (disposed || message.type !== "agent_update") return;
          const update = message.payload;
          if (update.kind === "upsert") upsert(update.agent);
          else remove(update.agentId);
        },
        error: (error) => console.error("live-usage: catalog subscription failed", error),
      });
    } catch (error) {
      console.error("live-usage: failed to list agents", error);
    }
  })();

  return async () => {
    disposed = true;
    removeWideStyle();
    for (const agentId of [...pills.keys()]) remove(agentId);
    await subscription?.release().catch(() => undefined);
  };
}
