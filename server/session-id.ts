/**
 * Resolve the provider-native session id for a Paseo agent.
 *
 * `runtimeInfo.sessionId` used to be the only source, but Paseo can leave it
 * null on live agents (seen with fresh `claude-dsccint` / dev models where
 * Paseo caches runtimeInfo before the Claude SDK session id is bound) while
 * `persistence.sessionId` already has the real id. Prefer runtimeInfo, then the
 * persistence handle, then what the client sent.
 */
export function pickAgentSessionId(
  runtimeInfo: { sessionId?: string | null } | null | undefined,
  persistence:
    | { sessionId?: string | null; nativeHandle?: string | null }
    | null
    | undefined,
  known: string | null | undefined,
): string | null {
  const pick = (value: string | null | undefined): string | null => {
    if (typeof value !== "string") return null;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  };
  return (
    pick(runtimeInfo?.sessionId) ??
    pick(persistence?.sessionId) ??
    pick(persistence?.nativeHandle) ??
    pick(known)
  );
}
